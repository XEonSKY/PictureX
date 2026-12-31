import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import {
    AppError,
    type PixivDownloadResult,
    type PixivDownloadTarget,
} from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { getAlbumRecord } from '../../data/album/registry'
import { openAlbumStore } from '../../data/album/album-store'
import { withAlbumRecordWriteLock } from '../../data/locks'
import { writeAsset } from '../../data/import/writer'
import { hashFile } from '../../data/import/hash'
import { detectMedia } from '../../data/media/mime'
import { mergeAssetTagIds, resolveTagIds } from '../../data/tags/asset-tags'
import type { PixivUgoiraMeta } from './client'
import type { PixivIllustDetail } from './client'
import type { PixivImageCache } from './image-cache'
import { pixivFetch } from './pixiv-connection'
import { upsertPixivWork } from './store'
import { convertUgoira, extractZipEntries } from './ugoira'

/** 单个作品最多写入的标签数。 */
const MAX_TAGS_PER_ASSET = 20

/** 动图 ZIP 的体积上限：256 MB。 */
const UGOIRA_ZIP_MAX_BYTES = 256 * 1024 * 1024

/** 动图 ZIP 下载需要的 Referer。 */
const PIXIV_REFERER = 'https://www.pixiv.net/'

/** 批量下载日志接口。 */
export interface PixivDownloadLogger {
    /** 普通日志 */
    info: (message: string, meta?: unknown) => void
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
}

/** 批量下载所需的客户端能力。 */
export interface PixivDownloadClient {
    /**
     * 获取插画详情。
     *
     * @param id 插画 ID
     * @param signal 可选取消信号
     * @returns 插画详情
     */
    illustDetail(id: string, signal?: AbortSignal): Promise<PixivIllustDetail>
    /**
     * 获取动图元数据；省略时动图按普通作品的分页地址处理。
     *
     * @param id 插画 ID
     * @returns 动图元数据
     */
    ugoiraMeta?(id: string): Promise<PixivUgoiraMeta>
    /**
     * 收藏或取消收藏作品；省略时跳过 bookmarkAfter。
     *
     * @param illustId 插画 ID
     * @param bookmarked 目标状态
     * @param restrict 收藏可见性
     * @returns 写入后的收藏状态
     */
    setBookmark?(
        illustId: string,
        bookmarked: boolean,
        restrict?: 'public' | 'private',
    ): Promise<unknown>
}

/** 批量下载选项。 */
export interface PixivDownloadOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录，用于落临时文件与动图缓存 */
    readonly dataDir: string
    /** Pixiv 客户端 */
    readonly client: PixivDownloadClient
    /** 要下载的作品 ID 列表，按顺序串行处理 */
    readonly illustIds: readonly string[]
    /** 下载目标：相册或磁盘文件夹 */
    readonly target: PixivDownloadTarget
    /** 动图是否转成 GIF 落盘；关闭时按帧保存 */
    readonly ugoiraToGif: boolean
    /** 下载成功后是否顺手公开收藏 */
    readonly bookmarkAfter: boolean
    /** 日志，省略时不输出 */
    readonly logger?: PixivDownloadLogger
    /** 注入 fetch，省略时走带代理与限流的模块化网络请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
    /** Pixiv 图片缓存；用于下载原图字节（遵守代理、镜像与缓存） */
    readonly imageCache?: PixivImageCache
    /** 进度回调：当前处理完的作品数与总数 */
    readonly onProgress?: (done: number, total: number) => void
    /** 单件作品成功写入相册后回调新增资产序号 */
    readonly onAssetsWritten?: (albumId: number, seqs: readonly number[]) => void
    /** 作品资料写入后回调 */
    readonly onWorkIngested?: () => void
    /** 取消信号，触发后在下一个作品前停止 */
    readonly signal?: AbortSignal
    /** 暂停等待：任务暂停时挂起，恢复后继续 */
    readonly waitIfPaused?: () => Promise<void>
    /** 注入时钟，便于测试 */
    readonly now?: () => number
}

/** 待落盘的单个文件。 */
interface PendingFile {
    /** 文件名，如 123_p1.jpg 或 123.gif */
    readonly filename: string
    /** 扩展名，不含点 */
    readonly ext: string
    /** MIME 类型 */
    readonly mime: string
    /** 文件字节 */
    readonly data: Buffer
}

/** 单件作品的落盘统计。 */
interface SaveOutcome {
    /** 本次实际写入的文件数 */
    readonly saved: number
    /** 完整可用的页数（含已存在的跳过页） */
    readonly completed: number
    /** 期望页数 */
    readonly expected: number
}

/** 落盘上下文。 */
interface PersistContext {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录 */
    readonly dataDir: string
    /** 目标相册；文件夹目标时为 null */
    readonly albumId: number | null
    /** 目标文件夹；相册目标时为 null */
    readonly dir: string | null
    /** 作品 ID */
    readonly illustId: string
    /** 要附加到相册资产的标签名 */
    readonly tags: readonly string[]
    /** 临时文件目录 */
    readonly tempDir: string
    /** 时间戳（毫秒） */
    readonly now: () => number
    /** 相册目标写入后追加的资产序号 */
    readonly writtenSeqs: number[]
}

/**
 * 把上游作品 ID 规整为可安全拼进文件名的片段。
 *
 * @param id 上游作品 ID
 * @returns 仅含安全字符的片段
 * @throws {AppError} 规整后为空时抛出
 */
function safeIllustId(id: string): string {
    const cleaned = id.replace(/[^0-9A-Za-z_-]/g, '')
    if (cleaned.length === 0) {
        throw new AppError('BAD_REQUEST', 'Pixiv 作品 ID 非法')
    }
    return cleaned
}

/**
 * 按 URL 猜测图片扩展名。
 *
 * @param url 图片地址
 * @returns 扩展名（不含点）；无法识别时为 jpg
 */
function guessExtension(url: string): string {
    try {
        const pathname = new URL(url).pathname
        const ext = extname(pathname).replace(/^\./, '').toLowerCase()
        return detectMedia(ext)?.kind === 'image' ? ext : 'jpg'
    } catch {
        return 'jpg'
    }
}

/**
 * 原子写入文件夹目标。
 *
 * @param path 目标路径
 * @param data 文件字节
 * @returns 无
 */
async function writeAtomic(path: string, data: Buffer): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.tmp-${randomBytes(4).toString('hex')}`
    try {
        await writeFile(temporary, data)
        await rename(temporary, path)
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
    }
}

/**
 * 目标文件夹里是否已有非空同名文件。
 *
 * @param path 目标路径
 * @returns 已存在且非空时为 true
 */
function hasLocalFile(path: string): boolean {
    try {
        const stats = statSync(path)
        return stats.isFile() && stats.size > 0
    } catch {
        return false
    }
}

/**
 * 相册里是否已有同名活动资产。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param filename 资产文件名
 * @returns 已有资产时为 true
 */
function albumHasFilename(database: AppDatabase, albumId: number, filename: string): boolean {
    const store = openAlbumStore(database, albumId)
    return (
        store
            .prepare(
                `SELECT 1 AS found FROM album_files
                 WHERE storage_key = ? AND deleted_at IS NULL LIMIT 1`,
            )
            .get(filename) !== undefined
    )
}

/**
 * 把单个文件落盘到相册或文件夹。
 *
 * 相册目标复用导入写入器生成缩略图所需的基础行，并按 Pixiv 文件名登记，后续由
 * 本地文件名匹配自动关联作品；文件夹目标直接原子写入文件。
 *
 * @param context 落盘上下文
 * @param file 待落盘文件
 * @returns 是否实际写入（已存在时为 false）
 */
async function persistFile(context: PersistContext, file: PendingFile): Promise<boolean> {
    if (context.dir !== null) {
        const target = join(context.dir, file.filename)
        if (hasLocalFile(target)) {
            return false
        }
        await writeAtomic(target, file.data)
        return true
    }
    const albumId = context.albumId
    if (albumId === null) {
        throw new AppError('INTERNAL', 'Pixiv 下载目标缺失')
    }
    if (albumHasFilename(context.database, albumId, file.filename)) {
        return false
    }
    const record = getAlbumRecord(context.database, albumId)
    if (!record || record.type !== 'normal') {
        throw new AppError('CONFLICT', '目标相册不支持写入文件')
    }
    const dataDir = join(record.path, '.px')
    const mediaRoot = resolve(record.path)
    await mkdir(context.tempDir, { recursive: true })
    const tempPath = join(context.tempDir, `${randomBytes(8).toString('hex')}.${file.ext}`)
    await writeFile(tempPath, file.data)
    try {
        const sha256 = await hashFile(tempPath)
        const store = openAlbumStore(context.database, albumId)
        const written = await writeAsset({
            database: context.database,
            albumId,
            dataDir,
            mediaRoot,
            sourcePath: tempPath,
            filename: file.filename,
            ext: file.ext,
            mime: file.mime,
            kind: 'image',
            size: file.data.byteLength,
            sha256,
            seq: store.nextFileId(),
            now: context.now(),
        })
        context.writtenSeqs.push(written.seq)
        if (context.tags.length > 0) {
            mergeAssetTagIds(
                context.database,
                albumId,
                written.seq,
                resolveTagIds(context.database, albumId, [...context.tags], context.now()),
            )
        }
        return true
    } finally {
        await rm(tempPath, { force: true }).catch(() => undefined)
    }
}

/**
 * 读取响应体并校验体积上限。
 *
 * @param response 网络响应
 * @param maxBytes 上限字节
 * @returns 响应体
 * @throws {AppError} 超过上限时抛出
 */
async function readResponseLimited(response: Response, maxBytes: number): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new AppError('UNAVAILABLE', 'Ugoira 压缩包体积超过上限')
    }
    const body = response.body
    if (!body) {
        throw new AppError('UNAVAILABLE', 'Ugoira 压缩包响应为空')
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
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new AppError('UNAVAILABLE', 'Ugoira 压缩包体积超过上限')
        }
        chunks.push(value)
    }
    return Buffer.concat(chunks)
}

/**
 * 获取图片字节；优先走 Pixiv 图片缓存（继承代理与镜像设置）。
 *
 * @param options 图片缓存、地址与取消信号
 * @returns 字节、扩展名与 MIME
 */
async function downloadImageBytes(options: {
    readonly url: string
    readonly imageCache: PixivImageCache
    readonly signal?: AbortSignal
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
}): Promise<{ readonly data: Buffer; readonly ext: string; readonly mime: string }> {
    const entry = await options.imageCache.ensure({
        partition: 'original',
        url: options.url,
        ...(options.signal ? { signal: options.signal } : {}),
        priority: 'background',
    })
    const data = await options.imageCache.read(entry)
    const ext = entry.ext !== 'bin' ? entry.ext : guessExtension(options.url)
    const mime = detectMedia(ext)?.mime ?? 'image/jpeg'
    return { data, ext, mime }
}

/**
 * 读取动图元数据并绑定客户端方法。
 *
 * @param client 下载客户端
 * @param illustId 作品 ID
 * @returns 动图元数据
 */
async function readUgoiraMeta(
    client: PixivDownloadClient,
    illustId: string,
): Promise<PixivUgoiraMeta> {
    const method = client.ugoiraMeta?.bind(client)
    if (!method) {
        throw new AppError('BAD_REQUEST', 'Pixiv 客户端不支持动图元数据')
    }
    return method(illustId)
}

/**
 * 落盘普通作品的全部分页原图。
 *
 * @param context 落盘上下文
 * @param detail 插画详情
 * @param options 下载选项
 * @returns 落盘统计
 */
async function saveIllustPages(
    context: PersistContext,
    detail: PixivIllustDetail,
    options: PixivDownloadOptions,
): Promise<SaveOutcome> {
    const expected = detail.urls.length
    let saved = 0
    let completed = 0
    for (const [index, rawUrl] of detail.urls.entries()) {
        if (options.signal?.aborted === true) {
            break
        }
        try {
            const url = rawUrl.trim()
            if (url.length === 0) {
                throw new AppError('BAD_REQUEST', 'Pixiv 分页地址缺失')
            }
            const bytes = await downloadImageBytes({
                url,
                imageCache: requireImageCache(options),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            })
            const ext = bytes.ext
            const written = await persistFile(context, {
                filename: `${safeIllustId(detail.id)}_p${String(index)}.${ext}`,
                ext,
                mime: bytes.mime,
                data: bytes.data,
            })
            if (written) {
                saved += 1
            }
            completed += 1
        } catch (error) {
            options.logger?.warn('Pixiv 分页下载失败', {
                illustId: detail.id,
                pageIndex: index,
                message: error instanceof Error ? error.message : String(error),
            })
        }
    }
    return { saved, completed, expected }
}

/**
 * 取得图片缓存；未注入时抛出明确错误。
 *
 * @param options 下载选项
 * @returns 图片缓存
 */
function requireImageCache(options: PixivDownloadOptions): PixivImageCache {
    if (!options.imageCache) {
        throw new AppError('INTERNAL', 'Pixiv 图片缓存不可用')
    }
    return options.imageCache
}

/**
 * 把动图转成 GIF 后落盘。
 *
 * @param context 落盘上下文
 * @param detail 插画详情
 * @param options 下载选项
 * @returns 落盘统计
 */
async function saveUgoiraGif(
    context: PersistContext,
    detail: PixivIllustDetail,
    options: PixivDownloadOptions,
): Promise<SaveOutcome> {
    const client = options.client
    const metaMethod = client.ugoiraMeta?.bind(client)
    if (!metaMethod) {
        throw new AppError('BAD_REQUEST', 'Pixiv 客户端不支持动图元数据')
    }
    const converted = await convertUgoira({
        dataDir: options.dataDir,
        illustId: detail.id,
        client: { ugoiraMeta: metaMethod },
        format: 'gif',
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.fetchImpl
            ? {
                  fetchImpl: (...args: Parameters<typeof fetch>) => {
                      const [input, init] = args
                      const url =
                          typeof input === 'string'
                              ? input
                              : input instanceof URL
                                ? input.href
                                : input.url
                      return options.fetchImpl!(url, init)
                  },
              }
            : {}),
    })
    const data = await readFile(join(options.dataDir, 'cache', 'remote', converted.key))
    const ext = extname(converted.key).replace('.', '') || 'gif'
    const written = await persistFile(context, {
        filename: `${safeIllustId(detail.id)}.${ext}`,
        ext,
        mime: detectMedia(ext)?.mime ?? 'image/gif',
        data,
    })
    return { saved: written ? 1 : 0, completed: 1, expected: 1 }
}

/**
 * 按帧保存动图：解开上游 ZIP 后逐帧落盘。
 *
 * @param context 落盘上下文
 * @param detail 插画详情
 * @param options 下载选项
 * @returns 落盘统计
 */
async function saveUgoiraFrames(
    context: PersistContext,
    detail: PixivIllustDetail,
    options: PixivDownloadOptions,
): Promise<SaveOutcome> {
    const meta = await readUgoiraMeta(options.client, detail.id)
    const fetchImpl =
        options.fetchImpl ?? ((input: string, init?: RequestInit) => pixivFetch()(input, init))
    const response = await fetchImpl(meta.zipUrl, {
        headers: { Referer: PIXIV_REFERER },
        ...(options.signal ? { signal: options.signal } : {}),
    })
    if (!response.ok) {
        throw new AppError('UNAVAILABLE', `Ugoira 下载失败：HTTP ${String(response.status)}`)
    }
    const archive = await readResponseLimited(response, UGOIRA_ZIP_MAX_BYTES)
    const contents = new Map(extractZipEntries(archive).map((entry) => [entry.name, entry.data]))
    let saved = 0
    let completed = 0
    for (const [index, frame] of meta.frames.entries()) {
        if (options.signal?.aborted === true) {
            break
        }
        const data = contents.get(frame.file)
        if (!data) {
            options.logger?.warn('Ugoira 缺少帧文件', { illustId: detail.id, frame: frame.file })
            continue
        }
        const ext = extname(frame.file).replace('.', '') || 'jpg'
        const written = await persistFile(context, {
            filename: `${safeIllustId(detail.id)}_p${String(index)}.${ext}`,
            ext,
            mime: detectMedia(ext)?.mime ?? 'image/jpeg',
            data,
        })
        if (written) {
            saved += 1
        }
        completed += 1
    }
    return { saved, completed, expected: meta.frames.length }
}

/**
 * 把作品标签收集为去重后的名称列表。
 *
 * @param detail 插画详情
 * @returns 标签名
 */
function collectAssetTags(detail: PixivIllustDetail): string[] {
    const names: string[] = []
    const seen = new Set<string>()
    for (const raw of [...detail.tags, ...detail.translatedTags]) {
        const name = raw.trim()
        if (name.length === 0 || seen.has(name.toLowerCase())) {
            continue
        }
        seen.add(name.toLowerCase())
        names.push(name)
        if (names.length >= MAX_TAGS_PER_ASSET) {
            break
        }
    }
    return names
}

/**
 * 按作品 ID 批量下载 Pixiv 原图到相册或文件夹。
 *
 * 串行处理作品：先拉详情写入本地作品库，再按目标落盘；相册目标写入完整文件名
 * （`{id}_p{n}.{ext}`），后续本地匹配自动关联作品；文件夹目标直接落盘。
 *
 * @param options 下载选项
 * @returns 下载统计
 */
export async function downloadPixivWorks(
    options: PixivDownloadOptions,
): Promise<PixivDownloadResult> {
    const albumId = options.target.kind === 'album' ? options.target.albumId : null
    const dir = options.target.kind === 'folder' ? resolve(options.target.dir) : null
    if (dir !== null) {
        await mkdir(dir, { recursive: true })
    }
    if (albumId !== null) {
        const record = getAlbumRecord(options.database, albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (record.type !== 'normal') {
            throw new AppError('CONFLICT', '关联相册不支持写入文件')
        }
    }
    const tempDir = join(options.dataDir, 'tmp', `pixiv-download-${randomBytes(4).toString('hex')}`)
    const now = options.now ?? Date.now
    const failedIllustIds: string[] = []
    const partialIllustIds: string[] = []
    let works = 0
    let pages = 0
    let bookmarked = 0
    let missingPages = 0
    let partial = false
    const total = options.illustIds.length
    const runWork = async (illustId: string): Promise<void> => {
        await options.waitIfPaused?.()
        if (options.signal?.aborted === true) {
            return
        }
        try {
            const detail = await options.client.illustDetail(illustId, options.signal)
            if (detail.urls.length === 0 && !detail.isUgoira) {
                throw new AppError('UNAVAILABLE', 'Pixiv 作品没有可下载的分页地址')
            }
            upsertPixivWork(options.database, detail, now())
            options.onWorkIngested?.()
            const context: PersistContext = {
                database: options.database,
                dataDir: options.dataDir,
                albumId,
                dir,
                illustId: detail.id,
                tags: collectAssetTags(detail),
                tempDir,
                now,
                writtenSeqs: [],
            }
            const persist = async (): Promise<SaveOutcome> => {
                if (detail.isUgoira && options.client.ugoiraMeta) {
                    return options.ugoiraToGif
                        ? saveUgoiraGif(context, detail, options)
                        : saveUgoiraFrames(context, detail, options)
                }
                return saveIllustPages(context, detail, options)
            }
            const outcome =
                albumId !== null
                    ? await withAlbumRecordWriteLock(options.database, albumId, async () => {
                          return persist()
                      })
                    : await persist()
            if (albumId !== null && context.writtenSeqs.length > 0) {
                options.onAssetsWritten?.(albumId, context.writtenSeqs)
            }
            if (outcome.completed === 0) {
                throw new AppError('UNAVAILABLE', 'Pixiv 作品没有可落盘的文件')
            }
            pages += outcome.saved
            const complete = outcome.completed >= outcome.expected
            if (complete) {
                works += 1
            } else {
                partial = true
                partialIllustIds.push(detail.id)
                missingPages += Math.max(0, outcome.expected - outcome.completed)
            }
            if (complete && options.bookmarkAfter && options.client.setBookmark) {
                try {
                    await options.client.setBookmark(detail.id, true, 'public')
                    bookmarked += 1
                } catch (error) {
                    options.logger?.warn('Pixiv 收藏失败', {
                        illustId: detail.id,
                        message: error instanceof Error ? error.message : String(error),
                    })
                }
            }
        } catch (error) {
            failedIllustIds.push(illustId)
            options.logger?.warn('Pixiv 作品下载失败', {
                illustId,
                message: error instanceof Error ? error.message : String(error),
            })
        }
    }
    let done = 0
    for (const illustId of options.illustIds) {
        await runWork(illustId)
        done += 1
        options.onProgress?.(done, total)
        if (options.signal?.aborted === true) {
            break
        }
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    return {
        works,
        pages,
        failed: failedIllustIds.length,
        failedIllustIds,
        bookmarked,
        albumId,
        dir,
        partial,
        partialIllustIds,
        missingPages,
    }
}
