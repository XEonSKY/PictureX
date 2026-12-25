import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '../../../renderer/contracts'
import type { PixivFillResult } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { importMediaFileToAlbum } from '../../data/media/asset-write'
import { commonImageExtensionToMime, mimeToExtension } from '../../data/media/mime'
import { networkFetch } from '../../data/net/proxy'
import { mergeAssetTags } from '../../data/tags'
import { pixivAppHeaders } from './headers'
import { parseJsonStringArray } from './json-array'
import { adoptUnlinkedAssetByHash } from './local-cache'
import { markPixivWorksLocal, resolveDeviceId } from './store'
import { pixivTempDir } from './paths'
import { sleep } from '../../data/util'
import { hashFilePreferred } from '../../data/import/hash'

/** 单页原图体积上限：32MB。 */
const PAGE_MAX_BYTES = 32 * 1024 * 1024

/** Pixiv 图床要求的 Referer，只有 UA 没有 Referer 会被拒绝。 */
const PIXIV_REFERER = 'https://app-api.pixiv.net/'

/** 分P 下载参数。 */
export interface DownloadMissingPagesOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录，用于落临时文件与缩略图缓存 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 本机设备 ID */
    readonly deviceId: string
    /** 作品 ID，用于生成 `{illustId}_p{n}.{ext}` 文件名 */
    readonly illustId: string
    /** 作品各页原图地址，下标即 0 起的页序号 */
    readonly urls: readonly string[]
    /** 新资产要挂上的标签名，已去空去重；按合并语义写入，只新增绑定 */
    readonly tags: readonly string[]
    /** 取消信号，触发后在下一页前停止 */
    readonly signal?: AbortSignal
    /** 注入 fetch，省略时走带代理与限流的模块化网络请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
}

/** 分P 下载统计。 */
export interface DownloadMissingPagesResult {
    /** 成功下载并登记页数 */
    readonly downloaded: number
    /** 下载或登记失败页数 */
    readonly failed: number
}

/**
 * 读取相册内某件作品已登记的页序号集合。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @returns 已登记页序号（0 起）
 */
function listLinkedPageIndexes(
    database: AppDatabase,
    albumId: string,
    illustId: string,
): Set<number> {
    const rows = database
        .prepare('SELECT page_index FROM pixiv_links WHERE album_id = ? AND illust_id = ?')
        .all(albumId, illustId) as unknown as { page_index: number }[]
    return new Set(rows.map((row) => row.page_index))
}

/**
 * 判断相册是否只读引用。
 *
 * 关联相册的源目录不允许引擎写入，缺页下载直接跳过而不是逐页记为失败。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 关联相册返回 true；相册不存在返回 false
 */
function isReadonlyAlbum(database: AppDatabase, albumId: string): boolean {
    const row = database.prepare('SELECT kind FROM albums WHERE id = ?').get(albumId) as
        { kind: string } | undefined
    return row?.kind === 'linked'
}

/**
 * 读取响应体并逐块校验体积上限。
 *
 * 不信任 `content-length`：代理可能改写或省略该头，必须按实际字节累加判定。
 *
 * @param response 网络响应
 * @returns 响应体字节
 * @throws {AppError} 超过体积上限或读取失败时抛出
 */
async function readCappedBody(response: Response): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > PAGE_MAX_BYTES) {
        throw new AppError('BAD_REQUEST', 'Pixiv 分页图片体积超过上限')
    }
    const body = response.body
    if (!body) {
        throw new AppError('UNAVAILABLE', 'Pixiv 分页响应为空')
    }
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            break
        }
        if (!value) {
            continue
        }
        total += value.byteLength
        if (total > PAGE_MAX_BYTES) {
            await reader.cancel().catch(() => {})
            throw new AppError('BAD_REQUEST', 'Pixiv 分页图片体积超过上限')
        }
        chunks.push(value)
    }
    return Buffer.concat(chunks)
}

/**
 * 可被取消信号中断的等待。
 *
 * @param ms 等待毫秒
 * @param signal 取消信号
 * @returns 无
 * @throws {Error} 信号已取消或中途取消时抛出 AbortError
 */
function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) {
        return sleep(ms)
    }
    if (signal.aborted) {
        return Promise.reject(new DOMException('已取消', 'AbortError'))
    }
    return new Promise<void>((resolveWait, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolveWait()
        }, ms)
        const onAbort = (): void => {
            clearTimeout(timer)
            reject(new DOMException('已取消', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

/** 单页下载可注入的依赖。 */
export interface PageFetchOptions {
    /** 注入 fetch，省略时走带代理与限流的模块化网络请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
    /** 取消信号 */
    readonly signal?: AbortSignal
}

/** 单页下载结果。 */
export interface PageBytes {
    /** 图片字节 */
    readonly data: Buffer
    /** 落盘扩展名，不含点 */
    readonly ext: string
    /** MIME 类型 */
    readonly mime: string
}

/**
 * 下载单页原图字节。
 *
 * 请求头沿用官方客户端标识并补上 Referer；网络实现可注入，便于测试离线跑通。
 * 批量下载直接复用这里，32MB 上限与响应类型校验只有一份实现。
 *
 * @param url 原图地址
 * @param options 可注入的下载依赖
 * @returns 图片字节与落盘格式
 * @throws {AppError} 上游返回非 2xx、类型不受支持或体积超限时抛出
 */
export async function fetchPageBytes(
    url: string,
    options: PageFetchOptions = {},
): Promise<PageBytes> {
    const fetchImpl =
        options.fetchImpl ??
        ((input: string, init?: RequestInit) => networkFetch('pixiv', input, init))
    let response: Response | null = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await fetchImpl(url, {
            headers: { ...pixivAppHeaders(), Referer: PIXIV_REFERER },
            ...(options.signal ? { signal: options.signal } : {}),
        })
        if (current.status !== 429) {
            response = current
            break
        }
        // 图床限流：按 Retry-After 或指数退避后重试，最多三次。
        // 最长可能等 60 秒，必须可取消：否则用户取消下载后连接仍在睡觉。
        const retryAfter = Number(current.headers.get('retry-after') ?? 0)
        const wait = Math.min(60_000, retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt)
        await current.body?.cancel().catch(() => undefined)
        await waitAbortable(wait, options.signal)
    }
    if (!response) {
        throw new AppError('UNAVAILABLE', 'Pixiv 分页下载被限流，重试后仍失败')
    }
    if (!response.ok) {
        throw new AppError('UNAVAILABLE', `Pixiv 分页下载失败：HTTP ${String(response.status)}`)
    }
    const rawType = response.headers.get('content-type') ?? ''
    // 扩展名只按响应类型推导，不看远端 URL 后缀；分P 只接受常用静态图片。
    const ext = mimeToExtension(rawType, { jpgAlias: true })
    const mime = ext === null ? null : commonImageExtensionToMime(ext)
    if (ext === null || mime === null) {
        throw new AppError('BAD_REQUEST', 'Pixiv 分页返回了不受支持的图片类型')
    }
    const data = await readCappedBody(response)
    if (data.byteLength === 0) {
        throw new AppError('UNAVAILABLE', 'Pixiv 分页响应为空')
    }
    return { data, ext, mime }
}

/**
 * 把相册缺失的分P 原图下载进相册。
 *
 * 判断缺页用作品缓存里的分页地址数量与相册内该作品已登记页序号的差集，已有页
 * 绝不重复下载（幂等）。下载后的文件沿用导入写入路径登记为新资产，文件名按
 * Pixiv 约定写成 `{illustId}_p{n}.{ext}`，并补写 `pixiv_links` 与标签；标签按合并语义
 * 写入（只新增绑定，命中已有资产时也不解绑其既有标签）。
 * 单页失败只记该页失败，不中断整批。
 *
 * @param options 下载参数
 * @returns 下载与失败页数
 */
export async function downloadMissingPages(
    options: DownloadMissingPagesOptions,
): Promise<DownloadMissingPagesResult> {
    if (isReadonlyAlbum(options.database, options.albumId)) {
        return { downloaded: 0, failed: 0 }
    }
    const linked = listLinkedPageIndexes(options.database, options.albumId, options.illustId)
    const missing = options.urls
        .map((url, index) => ({ url, index }))
        .filter((page) => !linked.has(page.index))
    if (missing.length === 0) {
        return { downloaded: 0, failed: 0 }
    }

    let downloaded = 0
    let failed = 0
    const tempDir = pixivTempDir(options.dataDir, 'page')
    for (const page of missing) {
        if (options.signal?.aborted === true) {
            break
        }
        try {
            const url = page.url.trim()
            if (url.length === 0) {
                throw new AppError('BAD_REQUEST', 'Pixiv 分页地址缺失')
            }
            const bytes = await fetchPageBytes(url, options)
            await mkdir(tempDir, { recursive: true })
            const tempPath = join(tempDir, `${randomBytes(8).toString('hex')}.${bytes.ext}`)
            await writeFile(tempPath, bytes.data)
            try {
                const sha256 = await hashFilePreferred(tempPath, options.signal)
                const reused = adoptUnlinkedAssetByHash({
                    database: options.database,
                    albumId: options.albumId,
                    illustId: options.illustId,
                    pageIndex: page.index,
                    sha256,
                    tags: options.tags,
                })
                if (reused !== null) {
                    downloaded += 1
                    continue
                }
                const written = await importMediaFileToAlbum({
                    database: options.database,
                    dataDir: options.dataDir,
                    albumId: options.albumId,
                    deviceId: options.deviceId,
                    sourcePath: tempPath,
                    filename: `${options.illustId}_p${String(page.index)}.${bytes.ext}`,
                    ext: bytes.ext,
                    mime: bytes.mime,
                    kind: 'image',
                    size: bytes.data.byteLength,
                    sha256,
                })
                options.database
                    .prepare(
                        `INSERT OR REPLACE INTO pixiv_links
                            (album_id, asset_seq, illust_id, page_index)
                         VALUES (?, ?, ?, ?)`,
                    )
                    .run(options.albumId, written.seq, options.illustId, page.index)
                // 补页同样产生本地资产：置「本地存在过」，作品库与本地计数立即增长。
                markPixivWorksLocal(options.database, [options.illustId], Date.now())
                if (options.tags.length > 0) {
                    mergeAssetTags(options.database, options.albumId, written.seq, [
                        ...options.tags,
                    ])
                }
                downloaded += 1
            } finally {
                await rm(tempPath, { force: true })
            }
        } catch {
            failed += 1
        }
    }
    return { downloaded, failed }
}

/** 单个资产最多写入的 Pixiv 标签数，与相册同步保持一致。 */
const maxTagsPerAsset = 20

/** 手动补全缺页的选项。 */
export interface FillPixivPagesOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录，用于落临时文件与缩略图缓存 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 只处理这些资产序号对应的作品；省略时处理相册内全部已登记作品 */
    readonly seqs?: readonly number[]
    /** 本机设备 ID；省略时取相册内已有资产 */
    readonly deviceId?: string
    /** 取消信号，触发后在下一个作品前停止 */
    readonly signal?: AbortSignal
    /** 注入 fetch，省略时走带代理与限流的模块化网络请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
}

/**
 * 列出相册内（可限定资产序号）已登记关联的作品 ID。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 限定资产序号，省略时不过滤
 * @returns 去重后的作品 ID
 */
function listLinkedIllustIds(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
): string[] {
    const conditions = ['album_id = ?']
    const params: Array<string | number> = [albumId]
    if (seqs && seqs.length > 0) {
        conditions.push(`asset_seq IN (${seqs.map(() => '?').join(', ')})`)
        params.push(...seqs)
    }
    const rows = database
        .prepare(
            `SELECT DISTINCT illust_id FROM pixiv_links
             WHERE ${conditions.join(' AND ')}
             ORDER BY illust_id ASC`,
        )
        .all(...params) as unknown as { illust_id: string }[]
    return rows.map((row) => row.illust_id)
}

/**
 * 读取某件作品补页所需的原图地址与标签。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @returns 分页地址与标签；本地没有该作品时返回空地址
 */
function readFillWork(database: AppDatabase, illustId: string): { urls: string[]; tags: string[] } {
    const row = database
        .prepare(
            `SELECT page_urls_json AS page_urls_json, tags_json AS tags_json,
                translated_tags_json AS translated_tags_json
             FROM pixiv_illusts WHERE id = ?`,
        )
        .get(illustId) as
        | {
              page_urls_json: string | null
              tags_json: string | null
              translated_tags_json: string | null
          }
        | undefined
    const tags = [
        ...parseJsonStringArray(row?.tags_json ?? null),
        ...parseJsonStringArray(row?.translated_tags_json ?? null),
    ]
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
        .slice(0, maxTagsPerAsset)
    return {
        urls: parseJsonStringArray(row?.page_urls_json ?? null),
        tags,
    }
}

/**
 * 手动补全相册内作品的缺失分P 原图。
 *
 * 同步只同步元数据，缺页由用户显式触发：先取这些资产对应作品的 illustId 去重，
 * 再用本地缓存的分页地址与相册内已登记页序号求差集，逐作品补齐。
 * 已有页计入 skipped，缺页下载后按导入流水线登记并在下一轮自动跳过（幂等）。
 *
 * @param options 补全选项
 * @returns 作品数、下载页数、失败页数与已完整而跳过的页数
 * @throws {Error} 数据库查询失败时抛出
 */
export async function fillPixivPages(options: FillPixivPagesOptions): Promise<PixivFillResult> {
    const result: PixivFillResult = { works: 0, downloaded: 0, failed: 0, skipped: 0 }
    if (isReadonlyAlbum(options.database, options.albumId)) {
        return result
    }
    const illustIds = listLinkedIllustIds(options.database, options.albumId, options.seqs)
    if (illustIds.length === 0) {
        return result
    }
    const deviceId = resolveDeviceId(options.database, options.albumId, options.deviceId)
    for (const illustId of illustIds) {
        if (options.signal?.aborted === true) {
            break
        }
        result.works += 1
        const work = readFillWork(options.database, illustId)
        if (work.urls.length === 0) {
            continue
        }
        const linked = listLinkedPageIndexes(options.database, options.albumId, illustId)
        const missing = work.urls.filter((_url, index) => !linked.has(index)).length
        result.skipped += work.urls.length - missing
        if (missing === 0) {
            continue
        }
        const pages = await downloadMissingPages({
            database: options.database,
            dataDir: options.dataDir,
            albumId: options.albumId,
            deviceId,
            illustId,
            urls: work.urls,
            tags: work.tags,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        })
        result.downloaded += pages.downloaded
        result.failed += pages.failed
    }
    return result
}
