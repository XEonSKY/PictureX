import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { AppError } from '../../../renderer/contracts'
import type { PixivDownloadResult, PixivDownloadTarget } from '../../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { importMediaFileToAlbum } from '../data/media/asset-write'
import { commonImageExtensionToMime } from '../data/media/mime'
import { networkFetch } from '../data/net/proxy'
import { mergeAssetTags } from '../data/tags'
import type { PixivIllustDetail, PixivUgoiraMeta } from './client'
import {
    isDownloadPageDone,
    markDownloadPage,
    readDownloadPages,
    verifyDownloadPages,
} from './download-pages'
import { fetchPageBytes } from './pages'
import { adoptUnlinkedAssetByHash } from './local-cache'
import { markPixivWorksLocal, resolveDeviceId, upsertPixivWork } from './store'
import { convertUgoira, extractZipEntries, getUgoiraMeta } from './ugoira'
import { pixivTempDir } from './paths'

/** 单个作品最多写入的 Pixiv 标签数。 */
const MAX_TAGS_PER_ASSET = 20

/** Pixiv 动图 ZIP 与网页端图片要求的 Referer。 */
const PIXIV_WEB_REFERER = 'https://www.pixiv.net/'

/**
 * 把上游作品 ID 规整为可安全拼进文件名的片段。
 *
 * 上游异常或镜像可能返回含路径分隔符/非法字符的 id，直接拼进文件名会写出目标目录或写失败（PIX-11）。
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

/** 动图 ZIP 体积上限：256 MB，避免异常上游/镜像返回超大响应把内存打爆（PIX-12）。 */
const UGOIRA_ZIP_MAX_BYTES = 256 * 1024 * 1024

/**
 * 读取响应体并按实际字节累加做体积上限校验（不仅信 content-length）。
 *
 * @param response 网络响应
 * @param maxBytes 体积上限
 * @returns 响应体字节
 * @throws {AppError} 超过上限或读取失败时抛出
 */
async function readBodyWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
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

/** 批量下载日志接口；只用到普通与警告两级。 */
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
     * @returns 插画详情
     */
    illustDetail(id: string): Promise<PixivIllustDetail>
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
    /** 本机设备 ID；相册目标省略时取相册内已有资产 */
    readonly deviceId?: string
    /** 注入 fetch，省略时走带代理与限流的模块化网络请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
    /** 取消信号，触发后在下一个作品前停止 */
    readonly signal?: AbortSignal
    /** 暂停等待：任务暂停时挂起，恢复后继续 */
    readonly waitIfPaused?: () => Promise<void>
    /** 注入时钟，便于测试 */
    readonly now?: () => number
}

/** 单次落盘上下文。 */
interface PersistContext {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎数据目录 */
    readonly dataDir: string
    /** 目标相册；文件夹目标时为 null */
    readonly albumId: string | null
    /** 目标文件夹；相册目标时为 null */
    readonly dir: string | null
    /** 本机设备 ID */
    readonly deviceId: string
    /** 作品 ID */
    readonly illustId: string
    /** 新资产要挂上的标签 */
    readonly tags: readonly string[]
    /** 临时文件目录 */
    readonly tempDir: string
}

/** 单件作品的落盘统计。 */
interface SaveOutcome {
    /** 本次实际写入的文件数 */
    readonly saved: number
    /** 完整可用的页数（含断点跳过的已成功页） */
    readonly completed: number
    /** 期望页数：普通作品为分页地址数，动图为帧数 */
    readonly expected: number
}

/** 待落盘的单个文件。 */
interface PendingFile {
    /** 文件名，如 123_p1.jpg 或 123.gif */
    readonly filename: string
    /** 页序号，0 起；动图 GIF 记为 0 */
    readonly pageIndex: number
    /** 扩展名，不含点 */
    readonly ext: string
    /** MIME 类型 */
    readonly mime: string
    /** 文件字节 */
    readonly data: Buffer
}

/**
 * 把只接受字符串地址的 fetch 适配成标准 fetch 签名。
 *
 * 动图转换内部按标准 fetch 调用，这里统一收口，避免每个调用点各写一遍类型转换。
 *
 * @param impl 只接受字符串地址的 fetch
 * @returns 标准 fetch
 */
function asFetch(impl: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
    return (input, init) => impl(input instanceof Request ? input.url : String(input), init)
}

/**
 * 把单个文件落盘：文件夹目标直接写入，相册目标走导入流水线并登记关联。
 *
 * 相册路径与分P 补页完全一致：临时文件 → {@link importMediaFileToAlbum} →
 * 写 pixiv_links 的 page_index 与资产标签，保证下载与同步产出的资产同构。
 *
 * @param context 落盘上下文
 * @param file 待落盘文件
 * @returns 无
 * @throws {AppError} 目标缺失或相册不可写时抛出
 */
async function persistFile(context: PersistContext, file: PendingFile): Promise<void> {
    if (context.dir !== null) {
        await writeFile(join(context.dir, file.filename), file.data)
        return
    }
    const albumId = context.albumId
    if (albumId === null) {
        throw new AppError('INTERNAL', 'Pixiv 下载目标缺失')
    }
    await mkdir(context.tempDir, { recursive: true })
    const tempPath = join(context.tempDir, `${randomBytes(8).toString('hex')}.${file.ext}`)
    await writeFile(tempPath, file.data)
    try {
        const sha256 = createHash('sha256').update(file.data).digest('hex')
        const reused = adoptUnlinkedAssetByHash({
            database: context.database,
            albumId,
            illustId: context.illustId,
            pageIndex: file.pageIndex,
            sha256,
            tags: context.tags,
        })
        if (reused !== null) {
            return
        }
        const written = await importMediaFileToAlbum({
            database: context.database,
            dataDir: context.dataDir,
            albumId,
            deviceId: context.deviceId,
            sourcePath: tempPath,
            filename: file.filename,
            ext: file.ext,
            mime: file.mime,
            kind: 'image',
            size: file.data.byteLength,
            sha256,
        })
        context.database
            .prepare(
                `INSERT OR REPLACE INTO pixiv_links
                    (album_id, asset_seq, illust_id, page_index)
                 VALUES (?, ?, ?, ?)`,
            )
            .run(albumId, written.seq, context.illustId, file.pageIndex)
        // 下载落盘同样是「本地存在」：不写这一位，作品库与本地计数都不会增长。
        markPixivWorksLocal(context.database, [context.illustId], Date.now())
        if (context.tags.length > 0) {
            // 合并写入：命中已有资产时保留其手打与 AI 标签。
            mergeAssetTags(context.database, albumId, written.seq, [...context.tags])
        }
    } finally {
        await rm(tempPath, { force: true })
    }
}

/**
 * 下载普通作品的全部分页原图。
 *
 * 单页失败只记日志、不中断其余页；相册目标会先读页级断点，已成功的页
 * （status = ok 且字节大于 0）直接跳过，实现任务重启后的续传。
 *
 * @param context 落盘上下文
 * @param detail 插画详情
 * @param options 下载选项
 * @returns 落盘与完整度统计
 */
async function saveIllustPages(
    context: PersistContext,
    detail: PixivIllustDetail,
    options: PixivDownloadOptions,
): Promise<SaveOutcome> {
    const expected = detail.urls.length
    // 只有相册目标复用断点：文件夹目标可能换目录，跨目标复用会误跳过。
    const albumId = context.albumId
    const resumable = albumId !== null
    const known = resumable ? readDownloadPages(context.database, albumId, detail.id) : new Map()
    const now = options.now ?? Date.now
    let saved = 0
    let completed = 0
    for (const [index, rawUrl] of detail.urls.entries()) {
        if (options.signal?.aborted === true) {
            break
        }
        if (resumable && isDownloadPageDone(known, index)) {
            completed += 1
            continue
        }
        try {
            const url = rawUrl.trim()
            if (url.length === 0) {
                throw new AppError('BAD_REQUEST', 'Pixiv 分页地址缺失')
            }
            const bytes = await fetchPageBytes(url, {
                ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            })
            await persistFile(context, {
                filename: `${safeIllustId(detail.id)}_p${String(index)}.${bytes.ext}`,
                pageIndex: index,
                ext: bytes.ext,
                mime: bytes.mime,
                data: bytes.data,
            })
            if (resumable) {
                markDownloadPage(context.database, {
                    albumId,
                    illustId: detail.id,
                    pageIndex: index,
                    status: 'ok',
                    bytes: bytes.data.byteLength,
                    now: now(),
                })
            }
            saved += 1
            completed += 1
        } catch (error) {
            if (resumable) {
                markDownloadPage(context.database, {
                    albumId,
                    illustId: detail.id,
                    pageIndex: index,
                    status: 'failed',
                    bytes: 0,
                    now: now(),
                })
            }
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
 * 把动图转换成 GIF 后落盘为 {id}.gif。
 *
 * 复用 {@link convertUgoira} 的下载、ZIP 解包与 ffmpeg 转码，转换结果先落在
 * 数据目录缓存里，再按同一套落盘路径写入目标（相册或文件夹）。
 *
 * @param context 落盘上下文
 * @param detail 插画详情
 * @param options 下载选项
 * @returns 落盘与完整度统计（GIF 恒为 1 页）
 * @throws {AppError} 客户端缺少动图能力或转码失败时抛出
 */
async function saveUgoiraGif(
    context: PersistContext,
    detail: PixivIllustDetail,
    options: PixivDownloadOptions,
): Promise<SaveOutcome> {
    const client = options.client
    // 客户端方法是类方法：解绑后 this 失效（取不到 this.request），必须显式回绑到实例。
    const boundUgoiraMeta = client.ugoiraMeta?.bind(client)
    if (!boundUgoiraMeta) {
        throw new AppError('BAD_REQUEST', 'Pixiv 客户端不支持动图元数据')
    }
    const converted = await convertUgoira({
        dataDir: options.dataDir,
        illustId: detail.id,
        client: { ugoiraMeta: boundUgoiraMeta },
        format: 'gif',
        // 透传取消信号：用户取消下载后不再继续转码/等待（PIX-12）。
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: asFetch(options.fetchImpl) }),
    })
    const data = await readFile(join(options.dataDir, 'cache', 'remote', converted.key))
    const ext = extname(converted.key).replace('.', '') || 'gif'
    await persistFile(context, {
        filename: `${safeIllustId(detail.id)}.${ext}`,
        pageIndex: 0,
        ext,
        mime: commonImageExtensionToMime(ext) ?? 'image/gif',
        data,
    })
    return { saved: 1, completed: 1, expected: 1 }
}

/**
 * 按帧保存动图：解开上游 ZIP 后逐帧写成 {id}_p{n}.{ext}。
 *
 * 与 GIF 分支共用落盘路径，区别只是每帧独立成一个文件。
 *
 * @param context 落盘上下文
 * @param detail 插画详情
 * @param options 下载选项
 * @returns 落盘与完整度统计（期望页数取 ZIP 内帧数）
 * @throws {AppError} 客户端缺少动图能力、ZIP 下载失败或缺少帧文件时抛出
 */
async function saveUgoiraFrames(
    context: PersistContext,
    detail: PixivIllustDetail,
    options: PixivDownloadOptions,
): Promise<SaveOutcome> {
    const client = options.client
    // 客户端方法是类方法：解绑后 this 失效（取不到 this.request），必须显式回绑到实例。
    const boundUgoiraMeta = client.ugoiraMeta?.bind(client)
    if (!boundUgoiraMeta) {
        throw new AppError('BAD_REQUEST', 'Pixiv 客户端不支持动图元数据')
    }
    const meta = await getUgoiraMeta({ ugoiraMeta: boundUgoiraMeta }, detail.id)
    const fetchImpl =
        options.fetchImpl ??
        ((input: string, init?: RequestInit) => networkFetch('pixiv', input, init))
    const response = await fetchImpl(meta.zipUrl, {
        headers: { Referer: PIXIV_WEB_REFERER },
        // 透传取消信号；并对响应体做体积上限校验，避免超大 ZIP 打爆内存（PIX-12）。
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) {
        throw new AppError('UNAVAILABLE', `Ugoira 下载失败：HTTP ${String(response.status)}`)
    }
    const archive = await readBodyWithLimit(response, UGOIRA_ZIP_MAX_BYTES)
    const contents = new Map(extractZipEntries(archive).map((entry) => [entry.name, entry.data]))
    let saved = 0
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
        await persistFile(context, {
            filename: `${safeIllustId(detail.id)}_p${String(index)}.${ext}`,
            pageIndex: index,
            ext,
            mime: commonImageExtensionToMime(ext) ?? 'image/jpeg',
            data,
        })
        saved += 1
    }
    return { saved, completed: saved, expected: meta.frames.length }
}

/**
 * 按作品 ID 批量下载 Pixiv 原图到相册或文件夹。
 *
 * 串行处理每个作品：先拉一次详情并写入本地作品缓存，再按目标落盘。
 * 动图在 ugoiraToGif 时转 GIF，否则按帧保存；普通作品逐页下载原图，
 * 沿用分P 补页的 32MB 上限、Referer 与官方 UA。单个作品失败只记入
 * failedIllustIds 并继续，不会中断整批。
 *
 * @param options 下载选项
 * @returns 下载统计
 * @throws {AppError} 相册不可写或目标缺失时抛出
 */
export async function downloadPixivWorks(
    options: PixivDownloadOptions,
): Promise<PixivDownloadResult> {
    const albumId = options.target.kind === 'album' ? options.target.albumId : null
    const dir = options.target.kind === 'folder' ? options.target.dir : null
    if (dir !== null) {
        await mkdir(dir, { recursive: true })
    }
    const deviceId =
        albumId === null ? '' : resolveDeviceId(options.database, albumId, options.deviceId)
    const tempDir = pixivTempDir(options.dataDir, 'download')
    const now = options.now ?? Date.now
    const failedIllustIds: string[] = []
    const partialIllustIds: string[] = []
    let works = 0
    let pages = 0
    let bookmarked = 0
    let missingPages = 0
    let partial = false
    for (const illustId of options.illustIds) {
        await options.waitIfPaused?.()
        if (options.signal?.aborted === true) {
            break
        }
        try {
            const detail = await options.client.illustDetail(illustId)
            if (detail.urls.length === 0 && !detail.isUgoira) {
                throw new AppError('UNAVAILABLE', 'Pixiv 作品没有可下载的分页地址')
            }
            upsertPixivWork(options.database, detail, now())
            const tags = [...detail.tags, ...detail.translatedTags]
                .map((name) => name.trim())
                .filter((name) => name.length > 0)
                .slice(0, MAX_TAGS_PER_ASSET)
            const context: PersistContext = {
                database: options.database,
                dataDir: options.dataDir,
                albumId,
                dir,
                deviceId,
                illustId: detail.id,
                tags,
                tempDir,
            }
            let outcome: SaveOutcome
            if (detail.isUgoira && options.client.ugoiraMeta) {
                outcome = options.ugoiraToGif
                    ? await saveUgoiraGif(context, detail, options)
                    : await saveUgoiraFrames(context, detail, options)
            } else {
                outcome = await saveIllustPages(context, detail, options)
            }
            if (outcome.completed === 0) {
                throw new AppError('UNAVAILABLE', 'Pixiv 作品没有可落盘的文件')
            }
            works += 1
            pages += outcome.saved
            // 相册目标以断点记录的页数与字节为准；文件夹目标只看本次落盘数量。
            let complete = outcome.completed >= outcome.expected
            if (albumId !== null && !detail.isUgoira) {
                complete = verifyDownloadPages(
                    options.database,
                    albumId,
                    detail.id,
                    outcome.expected,
                ).complete
            }
            if (!complete) {
                partial = true
                partialIllustIds.push(detail.id)
                missingPages += Math.max(0, outcome.expected - outcome.completed)
            }
            if (options.bookmarkAfter && options.client.setBookmark) {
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
