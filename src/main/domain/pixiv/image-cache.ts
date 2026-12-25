import { createHash, randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import {
    mkdir as mkdirAsync,
    readFile,
    readdir as readdirAsync,
    rename as renameAsync,
    rm as rmAsync,
    stat as statAsync,
    unlink as unlinkAsync,
    writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { pixivCacheDir } from './paths'
import type { PixivImageEvent, PixivImagePhase } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { mimeToExtension } from '../../data/media/mime'
import { toUnixSeconds } from '../../data/util/time'
import { pixivFetch } from './pixiv-connection'
import { pixivAppHeaders } from './headers'
import { pixivImageCandidates } from './mirrors'
import { pixivOriginalPackDir, pixivThumbPackDir } from './paths'
import { encodeProfileImageOffthread } from '../../data/media/thumbs/warm'
import {
    clearProfilePack,
    enforceProfileQuota,
    probeProfileImage,
    profileImageDir,
    type ProfileImageKind,
    profilePackPath,
    profilePackStats,
    putProfileImage,
    readProfileImage,
    removeProfileImages,
    touchProfileImage,
} from './profile-pack'

/**
 * Pixiv 图片缓存分区。
 *
 * 四个分区各自独立计配额，互不挤占：缩略图被淘汰不应连带清掉原图。
 * 这是**分区类型**；创建参数里的 `partitionQuotaBytes` 是按分区覆盖配额，两者别混用。
 */
export type PixivImagePartition = 'thumb' | 'large' | 'avatar' | 'cover' | 'original'

/** 全部分区，顺序固定，用于遍历与统计。 */
export const PIXIV_IMAGE_PARTITIONS: readonly PixivImagePartition[] = [
    'thumb',
    'large',
    'avatar',
    'cover',
    'original',
]

/**
 * 各分区默认配额（字节）。
 *
 * 缩略图数量最多所以额度最大；头像与封面是小图，额度较小；原图单张最大，给到 1 GB。
 */
export const PIXIV_IMAGE_PARTITION_QUOTA_BYTES: Readonly<Record<PixivImagePartition, number>> = {
    thumb: 512 * 1024 * 1024,
    large: 1024 * 1024 * 1024,
    avatar: 64 * 1024 * 1024,
    cover: 128 * 1024 * 1024,
    original: 2 * 1024 * 1024 * 1024,
}

/**
 * 每个分区允许的图片类型白名单。
 *
 * 原图分区额外接受 mp4（动图兜底）与 bin（响应类型未知时的占位落点），
 * 其余分区只放静态图片，避免把视频或未知类型塞进网格。
 */
const PIXIV_IMAGE_PARTITION_EXTENSIONS: Readonly<Record<PixivImagePartition, readonly string[]>> = {
    // 头像与封面在上游确实存在 gif（用户上传的动图头像），webp 同理；一并放行，
    // 否则这些作者的头像会一直下载失败。
    thumb: ['jpg', 'png', 'webp'],
    large: ['jpg', 'png', 'webp'],
    avatar: ['jpg', 'png', 'webp', 'gif'],
    cover: ['jpg', 'png', 'webp', 'gif'],
    original: ['jpg', 'png', 'webp', 'gif', 'bin', 'mp4'],
}

/** 缓存键哈希长度，与既有图片缓存保持一致。 */
const CACHE_KEY_HASH_LENGTH = 32

/**
 * 资料图片（头像/封面）分区：落 pack 而不是单文件。
 *
 * 头像与封面在页面里通常成百上千张，单文件会产生大量小文件并拖慢目录扫描；
 * 统一进 pack 后仍按分区计配额并做 LRU 重写。
 */

/**
 * 生成同路径的替代扩展名地址。
 *
 * Pixiv 原图保留上传格式，`_master1200.jpg` 推导或旧缓存可能给出 jpg；
 * 非 JPEG 作品在 `img-original` 下只有 png/webp，按常见扩展名补试一次。
 *
 * @param url 已失败的图片地址
 * @returns 替代地址列表；无法解析时为空
 */
function alternativeExtensions(url: string): string[] {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return []
    }
    const match = /^(.*)\.([A-Za-z0-9]+)$/.exec(parsed.pathname)
    if (!match?.[1]) {
        return []
    }
    const base = match[1]
    const current = (match[2] ?? '').toLowerCase()
    return ['png']
        .filter((ext) => ext !== current)
        .map((ext) => {
            const next = new URL(parsed.toString())
            next.pathname = base + '.' + ext
            return next.toString()
        })
}

/** 列表图（缩略图/头像/封面）下载超时：上游卡住时尽快失败，避免占住下载槽位。 */
const LIST_IMAGE_FETCH_TIMEOUT_MS = 10_000

/** 原图下载超时：数千像素的 JPEG/PNG 经代理常要十几秒，超时由查看器提示重试。 */
const ORIGINAL_FETCH_TIMEOUT_MS = 120_000

/**
 * 按分区取单张下载超时。
 *
 * @param partition 缓存分区
 * @returns 超时毫秒
 */
function fetchTimeoutMs(partition: PixivImagePartition): number {
    if (partition === 'original') {
        return ORIGINAL_FETCH_TIMEOUT_MS
    }
    return partition === 'large' ? 60_000 : LIST_IMAGE_FETCH_TIMEOUT_MS
}

/** 同时进行的图片下载上限：整屏缩略图并发会打满代理并让列表长时间空白。 */
const MAX_CONCURRENT_FETCHES = 4

/** 当前正在进行的图片下载数。 */
let activeFetches = 0

/** 等待中的下载请求。 */
const fetchWaiters: (() => void)[] = []

/**
 * 申请一个下载名额，超过上限时排队。
 *
 * 名额在释放时直接移交给等待者、不做「先减后加」，避免两个并发者同时看到空位导致超限（PIX-09）。
 *
 * @param signal 可选取消信号，排队期间可被打断
 * @returns 释放函数
 */
async function acquireFetchSlot(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted === true) {
        throw new Error('图片下载已取消')
    }
    if (activeFetches < MAX_CONCURRENT_FETCHES) {
        activeFetches += 1
        return releaseFetchSlot
    }
    await new Promise<void>((resolve, reject) => {
        const waiter = (): void => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }
        const onAbort = (): void => {
            const index = fetchWaiters.indexOf(waiter)
            if (index >= 0) {
                fetchWaiters.splice(index, 1)
            }
            reject(new Error('图片下载已取消'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        fetchWaiters.push(waiter)
    })
    // 名额已由释放方直接转交（activeFetches 计数不变），这里不能再自增。
    return releaseFetchSlot
}

/**
 * 释放下载名额：有等待者就直接移交名额，否则递减计数。
 *
 * @returns 无
 */
function releaseFetchSlot(): void {
    const next = fetchWaiters.shift()
    if (next) {
        // 直接把名额转交给等待者，计数保持不变。
        next()
        return
    }
    activeFetches = Math.max(0, activeFetches - 1)
}
/** 列表图（缩略图/头像/封面）单张体积上限：32 MB。 */
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

/** 原图单张体积上限：数千万像素的 PNG 常见 20–60 MB，按分区放宽到 128 MB。 */
const ORIGINAL_MAX_BYTES = 128 * 1024 * 1024

/**
 * 按分区取单张体积上限。
 *
 * @param partition 缓存分区
 * @returns 字节数
 */
function maxBytesOf(partition: PixivImagePartition): number {
    if (partition === 'original') {
        return ORIGINAL_MAX_BYTES
    }
    return partition === 'large' ? 64 * 1024 * 1024 : DEFAULT_MAX_BYTES
}

/** 默认允许的图床域名后缀。 */
const DEFAULT_HOST_SUFFIXES: readonly string[] = ['pximg.net', 'pixiv.net']

/** Pixiv 图床要求的 Referer。 */
const PIXIV_REFERER = 'https://app-api.pixiv.net/'

/** 创建缓存管理器参数。 */
export interface PixivImageCacheOptions {
    /** 引擎数据目录，落点固定为 `<dataDir>/cache/pixiv/<partition>` */
    readonly dataDir: string
    /** 按分区覆盖配额，未给出的分区用默认值 */
    readonly partitionQuotaBytes?: Partial<Record<PixivImagePartition, number>>
    /** 事件回调，状态跃迁时调用 */
    readonly events?: (event: PixivImageEvent) => void
    /** 注入 fetch */
    readonly fetchImpl?: typeof fetch
    /**
     * 每次取图时按当前连接方式构造 fetch。
     *
     * 图片缓存长期存活，注册时固定 `fetchImpl: pixivFetch()` 会让运行期切换代理/镜像不生效（PIX-10）。
     */
    readonly fetchFactory?: () => typeof fetch
    /** 注入时钟，便于测试 */
    readonly now?: () => number
    /** 允许的域名后缀，省略时只允许 Pixiv 图床 */
    readonly allowedHostSuffixes?: readonly string[]
    /** 读取当前自定义图床配置；空字符串表示只走官方 i.pximg.net */
    readonly imageHost?: () => string
    /** 应用数据库；提供后把缓存索引写进 `pixiv_image_cache`，供离线地址解析 */
    readonly database?: AppDatabase
}

/** 单次取图参数。 */
interface EnsurePixivImageOptions {
    /** 分区 */
    readonly partition: PixivImagePartition
    /** 远程地址 */
    readonly url: string
    /** 请求方作用域 ID，用于事件分流；省略时发往默认作用域 */
    readonly scope?: string
    /** 命中不回源；未命中直接抛错而不是静默下载 */
    readonly onlyCached?: boolean
    /** 附加请求头，与默认 Pixiv 请求头合并 */
    readonly headers?: Record<string, string>
    /** 本张体积上限，省略时 32 MB */
    readonly maxBytes?: number
    /** 取消信号：排队等待名额与下载阶段都可被打断（PIX-09） */
    readonly signal?: AbortSignal
}

/** 取图结果。 */
interface PixivImageCacheEntry {
    /** 缓存键（不含扩展名的 32 位摘要），可直接用于 `signCacheUrl` 的键部分 */
    readonly cacheKey: string
    /** 绝对路径；资料图片分区为对应 pack 文件 */
    readonly path: string
    /** 分区 */
    readonly partition: PixivImagePartition
    /** 扩展名；资料图片统一为 webp */
    readonly ext: string
    /** 字节数 */
    readonly bytes: number
    /** 是否命中本地文件（未回源） */
    readonly hit: boolean
    /**
     * 可直接交给 pxcache 协议的相对键。
     *
     * 单文件分区是 `<分区>/<文件名>`；资料图片 pack 是 `profile/<分区>/<缓存键>`。
     */
    readonly urlKey: string
    /** 资料图片编码后的像素宽度；单文件分区为 null */
    readonly width: number | null
    /** 资料图片编码后的像素高度；单文件分区为 null */
    readonly height: number | null
}

/** 单分区统计。 */
interface PixivImagePartitionStats {
    /** 分区 */
    readonly partition: PixivImagePartition
    /** 文件数 */
    readonly entries: number
    /** 占用字节 */
    readonly bytes: number
    /** 配额字节 */
    readonly quotaBytes: number
}

/**
 * 计算缓存键。
 *
 * 只对规范化后的 URL 求哈希，算法与既有图片缓存一致；URL 唯一即保证键唯一。
 *
 * @param url 规范化后的远程地址
 * @returns 32 位十六进制摘要
 */
export function pixivImageCacheKey(url: string): string {
    return createHash('sha256').update(url).digest('hex').slice(0, CACHE_KEY_HASH_LENGTH)
}

/**
 * 判断域名是否在允许范围内。
 *
 * @param host 主机名
 * @param suffixes 允许的域名后缀
 * @returns 是否允许
 */
function isAllowedHost(host: string, suffixes: readonly string[]): boolean {
    const lower = host.toLowerCase()
    return suffixes.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`))
}

/**
 * 规范化并校验远程地址。
 *
 * 统一走 WHATWG 规范化结果（小写主机、补根路径），保证同一地址恒得同一键。
 *
 * @param raw 原始地址
 * @param suffixes 允许的域名后缀
 * @returns 规范化后的地址
 * @throws {Error} 地址非法、非 https 或域名不在白名单时抛出
 */
function normalizeUrl(raw: string, suffixes: readonly string[]): string {
    let parsed: URL
    try {
        parsed = new URL(raw)
    } catch {
        throw new Error('远程地址非法')
    }
    // 只接受 https：代理路由与桌面协议都只认 https，缓存层放行 http 会让
    // 同一份图在不同路径上出现可被中间人替换的明文副本。
    if (parsed.protocol !== 'https:') {
        throw new Error('远程地址协议不受支持')
    }
    if (!isAllowedHost(parsed.hostname, suffixes)) {
        throw new Error(`远程地址不在允许的域名内：${parsed.hostname}`)
    }
    return parsed.toString()
}

/**
 * 按响应类型推导扩展名，并校验是否在该分区白名单内。
 *
 * @param contentType 响应类型
 * @param partition 分区
 * @returns 扩展名
 * @throws {Error} 类型不在该分区白名单内时抛出
 */
function resolveExtension(contentType: string, partition: PixivImagePartition): string {
    // 扩展名只按响应类型推导，不看 URL 后缀；image/jpg 是上游会返回的非标准别名。
    const ext = mimeToExtension(contentType, { jpgAlias: true }) ?? 'bin'
    if (!PIXIV_IMAGE_PARTITION_EXTENSIONS[partition].includes(ext)) {
        throw new Error(`该分区不接受 ${ext} 类型：${partition}`)
    }
    return ext
}

/**
 * 从缓存文件名里还原纯键（去掉扩展名）。
 *
 * @param fileName 缓存文件名
 * @returns 32 位十六进制摘要
 */
function keyOfFileName(fileName: string): string {
    const index = fileName.lastIndexOf('.')
    return index > 0 ? fileName.slice(0, index) : fileName
}

/**
 * 逐块读取响应体，超上限立即中止。
 *
 * 逐块累加而不是先看 content-length，避免服务端不声明长度或谎报长度。
 *
 * @param response 响应
 * @param maxBytes 字节上限
 * @param onProgress 每读到一块字节时的回调；总长度未知时为 null
 * @returns 完整字节
 * @throws {Error} 超过上限或响应不可读时抛出
 */
async function readLimited(
    response: Response,
    maxBytes: number,
    onProgress?: (received: number, total: number | null) => void,
): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`远程图片超过 ${String(maxBytes)} 字节上限`)
    }
    const totalBytes = Number.isFinite(declared) && declared > 0 ? declared : null
    if (!response.body) {
        const buffer = Buffer.from(await response.arrayBuffer())
        onProgress?.(buffer.byteLength, totalBytes)
        return buffer
    }
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            break
        }
        total += value.byteLength
        if (total > maxBytes) {
            await reader.cancel()
            throw new Error(`远程图片超过 ${String(maxBytes)} 字节上限`)
        }
        chunks.push(Buffer.from(value))
        onProgress?.(total, totalBytes)
    }
    return Buffer.concat(chunks)
}

/** 分区内一个已有文件的描述。 */
interface PartitionFile {
    /** 文件名 */
    readonly name: string
    /** 字节数 */
    readonly bytes: number
    /** 最近修改时间，作为最近访问的近似 */
    readonly accessMs: number
}

/**
 * Pixiv 图片缓存管理器。
 *
 * 文件系统是唯一真相：命中就是看分区目录里是否存在 `<cacheKey>.<ext>`。
 * 写入走「同目录临时文件 + rename」，避免读到半截文件；单张超过该分区配额直接拒绝，
 * 分区超配额时按 LRU（近似用最近修改时间）淘汰最旧文件，直到回到配额内。
 */
export interface PixivImageCache {
    /** 数据目录 */
    readonly dataDir: string
    /** 分区根目录 `<dataDir>/cache/pixiv` */
    readonly rootDir: string
    /**
     * 返回分区目录。
     *
     * @param partition 分区
     * @returns 绝对路径
     */
    partitionDir(partition: PixivImagePartition): string
    /**
     * 判断本地是否已有该地址的缓存（只查本地，不发请求）。
     *
     * @param partition 分区
     * @param url 远程地址
     * @returns 命中时返回条目，否则 null
     */
    probe(partition: PixivImagePartition, url: string): PixivImageCacheEntry | null
    /**
     * 确保图片在本地：命中直接返回，未命中按分区白名单回源并缓存。
     *
     * @param options 取图参数
     * @returns 缓存条目
     * @throws {Error} 地址非法、类型不在白名单、超出单张上限或分区配额时抛出
     */
    ensure(options: EnsurePixivImageOptions): Promise<PixivImageCacheEntry>
    /**
     * 读取缓存文件内容。
     *
     * @param entry 缓存条目
     * @returns 文件字节
     * @throws {Error} 文件已被淘汰或读取失败时抛出
     */
    read(entry: PixivImageCacheEntry): Promise<Buffer>
    /**
     * 触发一次分包 LRU 淘汰，把每个分区压回配额内。
     *
     * @returns 被删除的文件数
     */
    enforceQuota(): Promise<number>
    /**
     * 统计各分区占用。
     *
     * @returns 四个分区的统计
     */
    stats(): Promise<PixivImagePartitionStats[]>
    /**
     * 删除单个地址的缓存文件，其余缓存保持不变。
     *
     * @param partition 分区
     * @param url 远程地址
     * @returns 删除的字节数，未缓存时为 0
     */
    remove(partition: PixivImagePartition, url: string): Promise<number>
    /**
     * 按分区整目录删除。
     *
     * @param partitions 要清理的分区，缺省为全部
     * @returns 删除的字节数
     */
    clear(partitions?: readonly PixivImagePartition[]): Promise<number>
}

/**
 * 创建 Pixiv 图片缓存管理器。
 *
 * @param options 创建参数
 * @returns 缓存管理器
 */
export function createPixivImageCache(options: PixivImageCacheOptions): PixivImageCache {
    const dataDir = options.dataDir
    const rootDir = pixivCacheDir(dataDir)
    const now = options.now ?? Date.now
    const suffixes = options.allowedHostSuffixes ?? DEFAULT_HOST_SUFFIXES
    /** 顺序事件序号，供 pixiv.image 事件使用 */
    let seq = 0
    /** 各分区的写入/淘汰串行链：异步化后仍保持同一分区一次只跑一轮淘汰。 */
    const partitionQueues = new Map<PixivImagePartition, Promise<void>>()

    /**
     * 在指定分区的串行链上执行写文件与淘汰，避免并发淘汰互相删到新文件。
     *
     * @param partition 分区
     * @param task 需要串行执行的任务
     * @returns 任务结果
     */
    function withPartitionLock<R>(
        partition: PixivImagePartition,
        task: () => Promise<R>,
    ): Promise<R> {
        const previous = partitionQueues.get(partition) ?? Promise.resolve()
        const next = previous.then(task, task)
        const settled = next.then(
            () => undefined,
            () => undefined,
        )
        partitionQueues.set(partition, settled)
        void settled.then(() => {
            if (partitionQueues.get(partition) === settled) {
                partitionQueues.delete(partition)
            }
        })
        return next
    }

    /**
     * 读取分区配额，未覆盖时用默认值。
     *
     * @param partition 分区
     * @returns 配额字节
     */
    function quotaOf(partition: PixivImagePartition): number {
        const overrides = options.partitionQuotaBytes
        const value = overrides ? overrides[partition] : undefined

        if (typeof value === 'number' && Number.isFinite(value)) {
            return value
        }
        return PIXIV_IMAGE_PARTITION_QUOTA_BYTES[partition]
    }

    /**
     * 发送一条单图缓存事件。
     *
     * @param scope 作用域 ID
     * @param cacheKey 缓存键
     * @param phase 阶段
     * @param progress 0..1 进度，未知时 null
     * @param error 失败原因
     * @param bytesReceived 已接收字节数
     * @param bytesTotal 总字节数；未知时 null
     * @returns 无
     */
    function emit(
        scope: string,
        cacheKey: string,
        phase: PixivImagePhase,
        progress: number | null,
        error?: string,
        bytesReceived?: number,
        bytesTotal?: number | null,
    ): void {
        const listener = options.events
        if (!listener) {
            return
        }
        seq += 1
        listener({
            type: 'pixiv.image',
            seq,
            scope,
            cacheKey,
            phase,
            progress,
            ...(error === undefined ? {} : { error }),
            ...(bytesReceived === undefined ? {} : { bytesReceived }),
            ...(bytesTotal === undefined ? {} : { bytesTotal }),
            at: now(),
        })
    }

    /**
     * 返回分区目录绝对路径。
     *
     * @param partition 分区
     * @returns 绝对路径
     */
    function partitionDir(partition: PixivImagePartition): string {
        return join(rootDir, partition)
    }

    /**
     * 判断分区是否用 pack + SQLite 索引存储。
     *
     * 头像、封面与作品缩略图都走 pack；original 仍按单文件保存。
     *
     * @param partition 分区
     * @returns 使用 pack 时返回 true
     */
    function isPackPartition(_partition: PixivImagePartition): _partition is ProfileImageKind {
        // 现在所有分区都落 pack：头像/封面、中图/大图、原图各一个目录。
        return true
    }

    /**
     * 返回 pack 所在目录。
     *
     * @param partition 分区
     * @returns 目录绝对路径
     */
    function packDirOf(partition: PixivImagePartition): string {
        if (partition === 'avatar' || partition === 'cover') {
            return profileImageDir(dataDir)
        }
        if (partition === 'original') {
            return pixivOriginalPackDir(dataDir)
        }
        return pixivThumbPackDir(dataDir)
    }

    /**
     * 异步列出分区内文件，供统计/清理/淘汰等可等待路径使用，避免阻塞主进程事件循环。
     *
     * @param partition 分区
     * @returns 文件描述数组；目录不存在时为空
     */
    async function listFilesAsync(partition: PixivImagePartition): Promise<PartitionFile[]> {
        const directory = partitionDir(partition)
        let names: string[]
        try {
            names = await readdirAsync(directory)
        } catch {
            return []
        }
        const files: PartitionFile[] = []
        for (const name of names) {
            if (name.endsWith('.tmp')) {
                continue
            }
            try {
                const info = await statAsync(join(directory, name))
                if (info.isFile()) {
                    files.push({ name, bytes: info.size, accessMs: info.mtimeMs })
                }
            } catch {
                // 并发删除导致的读取失败直接跳过
            }
        }
        return files
    }

    /**
     * 在一个分区内按 LRU 淘汰，直到占用回到配额内。
     *
     * @param partition 分区
     * @param preserve 本次刚写入、不允许被淘汰的文件名
     * @returns 删除的文件数
     */
    async function evictPartitionAsync(
        partition: PixivImagePartition,
        preserve?: string,
    ): Promise<number> {
        const quota = quotaOf(partition)
        const files = await listFilesAsync(partition)
        let total = 0
        for (const file of files) {
            total += file.bytes
        }
        if (total <= quota) {
            return 0
        }
        const candidates = files
            .filter((file) => file.name !== preserve)
            .sort((left, right) => left.accessMs - right.accessMs)
        let removed = 0
        for (const file of candidates) {
            if (total <= quota) {
                break
            }
            try {
                await unlinkAsync(join(partitionDir(partition), file.name))
                total -= file.bytes
                removed += 1
            } catch {
                // 文件被占用时留到下一轮淘汰
            }
        }
        return removed
    }

    /**
     * 把索引条目组装为对外的缓存条目。
     *
     * @param partition 分区
     * @param cacheKey 缓存键
     * @param packPath pack 文件路径
     * @param item 索引条目
     * @returns 缓存条目
     */
    function toCacheEntry(
        partition: PixivImagePartition,
        cacheKey: string,
        packPath: string,
        item: NonNullable<ReturnType<typeof probeProfileImage>>,
    ): PixivImageCacheEntry {
        return {
            cacheKey,
            path: packPath,
            partition,
            // 原图保留上游格式，扩展名只作展示；其余分区统一编码成 WebP。
            ext: partition === 'original' ? 'bin' : 'webp',
            bytes: item.bytes,
            hit: true,
            urlKey: partition + '/' + cacheKey,
            width: item.width > 0 ? item.width : null,
            height: item.height > 0 ? item.height : null,
        }
    }

    /**
     * 在分区里查找缓存键对应的文件（同步版本，供 probe 与测试使用）。
     *
     * @param partition 分区
     * @param cacheKey 缓存键
     * @returns 命中的条目，未命中为 null
     */
    function locate(partition: PixivImagePartition, cacheKey: string): PixivImageCacheEntry | null {
        const item = probeProfileImage(packDirOf(partition), partition, cacheKey)
        if (!item) {
            return null
        }
        // 索引还在但 pack 被删/截断时不能报命中，否则响应会 404 而不是回源。
        const packPath = profilePackPath(packDirOf(partition), partition)
        try {
            if (item.offset + item.length > statSync(packPath).size) {
                return null
            }
        } catch {
            return null
        }
        return toCacheEntry(partition, cacheKey, packPath, item)
    }

    /**
     * 异步查找缓存条目：校验 pack 大小时不阻塞主进程事件循环。
     *
     * @param partition 分区
     * @param cacheKey 缓存键
     * @returns 命中的条目，未命中为 null
     */
    async function locateAsync(
        partition: PixivImagePartition,
        cacheKey: string,
    ): Promise<PixivImageCacheEntry | null> {
        const item = probeProfileImage(packDirOf(partition), partition, cacheKey)
        if (!item) {
            return null
        }
        const packPath = profilePackPath(packDirOf(partition), partition)
        try {
            if (item.offset + item.length > (await statAsync(packPath)).size) {
                return null
            }
        } catch {
            return null
        }
        return toCacheEntry(partition, cacheKey, packPath, item)
    }

    /**
     * 原子写入：先写同目录临时文件再 rename。
     *
     * @param partition 分区
     * @param fileName 缓存文件名
     * @param data 文件字节
     * @returns 条目
     * @throws {Error} 写文件或改名失败时抛出
     */
    async function writeAtomic(
        partition: PixivImagePartition,
        fileName: string,
        data: Buffer,
    ): Promise<PixivImageCacheEntry> {
        const directory = partitionDir(partition)
        await mkdirAsync(directory, { recursive: true })
        const target = join(directory, fileName)
        const temp = join(directory, `${fileName}.${randomBytes(6).toString('hex')}.tmp`)
        try {
            await writeFile(temp, data)
            await renameAsync(temp, target)
        } catch (error) {
            try {
                await unlinkAsync(temp)
            } catch {
                // 临时文件已被清理
            }
            throw error
        }
        return {
            cacheKey: keyOfFileName(fileName),
            path: target,
            partition,
            ext: fileName.slice(fileName.lastIndexOf('.') + 1),
            bytes: data.length,
            hit: false,
            urlKey: partition + '/' + fileName,
            width: null,
            height: null,
        }
    }

    /**
     * 按分区推导缓存来源。
     *
     * 头像与封面属于用户资料图片，其余分区都是在线浏览产生的图片缓存；
     * `local` 预留给本地来源的条目，当前落盘路径不会写这个值。
     *
     * @param partition 缓存分区
     * @returns 索引来源
     */
    function sourceOfPartition(partition: PixivImagePartition): 'online' | 'profile' {
        return partition === 'avatar' || partition === 'cover' ? 'profile' : 'online'
    }

    /**
     * 把缓存条目写进索引表，供离线地址解析使用。
     *
     * 命中已有文件时只刷新 `last_access`，不用分区默认值覆盖原来源，
     * 避免把之前已标记的来源改写成另一类。
     *
     * @param entry 缓存条目
     * @param url 规范化后的远程地址
     * @param hit 是否命中已有文件
     * @returns 无
     */
    function indexEntry(entry: PixivImageCacheEntry, url: string, hit: boolean): boolean {
        const db = options.database
        if (!db) {
            return false
        }
        const now = toUnixSeconds(options.now ? options.now() : Date.now())
        if (hit) {
            // 命中写入节流：1 小时内重复命中不再写 WAL，避免滚动列表时产生大量写放大。
            const existing = db
                .prepare('SELECT last_access FROM pixiv_image_cache WHERE cache_key = ?')
                .get(entry.cacheKey) as { last_access: number } | undefined
            if (existing && now - existing.last_access < 3600) {
                return false
            }
        }
        const sourceUpdate = hit ? '' : ',\n                source = excluded.source'
        db.prepare(
            `INSERT INTO pixiv_image_cache
                (cache_key, url, partition, ext, bytes, width, height, fetched_at,
                 last_access, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(cache_key) DO UPDATE SET
                url = excluded.url,
                partition = excluded.partition,
                ext = excluded.ext,
                bytes = excluded.bytes,
                width = excluded.width,
                height = excluded.height,
                last_access = excluded.last_access${sourceUpdate}`,
        ).run(
            entry.cacheKey,
            url,
            entry.partition,
            entry.ext,
            entry.bytes,
            entry.width,
            entry.height,
            now,
            now,
            sourceOfPartition(entry.partition),
        )
        if (hit) {
            db.prepare('UPDATE pixiv_image_cache SET last_access = ? WHERE cache_key = ?').run(
                now,
                entry.cacheKey,
            )
        }
        return true
    }

    /**
     * 脱敏失败原因：去掉查询串参数并截断，避免令牌进入事件。
     *
     * @param message 原始信息
     * @returns 脱敏后的信息
     */
    function redactError(message: string): string {
        return message.replace(/[?&][^\s?&]+=[^\s&]*/g, '').slice(0, 200)
    }

    /**
     * 判断异常是否来自下载超时。
     *
     * @param error 捕获到的异常
     * @returns 超时为 true
     */
    function isTimeoutError(error: unknown): boolean {
        if (!(error instanceof Error)) {
            return false
        }
        return (
            error.name === 'TimeoutError' ||
            error.name === 'AbortError' ||
            /aborted due to timeout|timed? ?out/i.test(error.message)
        )
    }

    /**
     * 把取图异常压成一行可展示的原因。
     *
     * 超时不把底层英文原样抛给界面：用户需要知道的是「等了多久」，而不是 undici 的
     * 内部描述；其余失败仍然保留脱敏后的上游原因。
     *
     * @param error 捕获到的异常
     * @param timeoutMs 本次下载的超时毫秒
     * @returns 单行原因
     */
    function describeFetchFailure(error: unknown, timeoutMs: number): string {
        if (isTimeoutError(error)) {
            return `下载超时（${String(Math.round(timeoutMs / 1000))} 秒）`
        }
        return redactError(error instanceof Error ? error.message : '图片缓存失败')
    }

    /**
     * 判断本地是否已有缓存。
     *
     * @param partition 分区
     * @param url 远程地址
     * @returns 命中条目或 null
     */
    function probe(partition: PixivImagePartition, url: string): PixivImageCacheEntry | null {
        return locate(partition, pixivImageCacheKey(normalizeUrl(url, suffixes)))
    }

    /**
     * 确保图片在本地。
     *
     * 事件只在状态跃迁时发：queued → resolving → fetching → decoding → done，
     * 任一环节失败发 failed 并带脱敏原因；命中本地时不发事件。
     *
     * @param request 取图参数
     * @returns 缓存条目
     * @throws {Error} 地址非法、类型不在白名单或超出单张上限时抛出
     */
    async function ensureInternal(request: EnsurePixivImageOptions): Promise<PixivImageCacheEntry> {
        const url = normalizeUrl(request.url, suffixes)
        const partition = request.partition
        const timeoutMs = fetchTimeoutMs(partition)
        const cacheKey = pixivImageCacheKey(url)
        const scope = request.scope ?? 'pixiv-image-cache'
        const probed = await locateAsync(partition, cacheKey)
        if (probed) {
            const touched = indexEntry(probed, url, true)
            if (touched && isPackPartition(partition)) {
                touchProfileImage(packDirOf(partition), partition, cacheKey)
            }
            return probed
        }
        if (request.onlyCached === true) {
            throw new Error(`本地未缓存：${cacheKey}`)
        }
        const quota = quotaOf(partition)
        // 单张上限不超过分区配额：配额更小时以配额为准，超限的图下来也要立刻被淘汰，白费流量。
        const maxBytes = Math.min(request.maxBytes ?? maxBytesOf(partition), quota)
        if (request.maxBytes !== undefined && request.maxBytes >= quota) {
            // 单张就装不下时直接拒绝，不发请求。
            emit(scope, cacheKey, 'failed', null, '单张体积超过缓存配额')
            throw new Error('单张图片体积超过该分区缓存配额')
        }
        // 图片与 API 共用同一连接方式：enhanced 时同样走源站 IP + 无 SNI。
        // 每次按当前连接方式取 fetch，使运行期切换代理/镜像立即生效（PIX-10）。
        const fetcher = options.fetchImpl ?? options.fetchFactory?.() ?? pixivFetch()
        emit(scope, cacheKey, 'queued', null)
        emit(scope, cacheKey, 'resolving', null)
        // 整屏缩略图同时回源会打满代理；排队后失败与成功都能尽快返回。
        const releaseSlot = await acquireFetchSlot(request.signal)
        /** 单次 attempt 的取消信号：超时与外部取消任一触发即中断（PIX-09）。 */
        const attemptSignal = (): AbortSignal =>
            request.signal
                ? AbortSignal.any([AbortSignal.timeout(timeoutMs), request.signal])
                : AbortSignal.timeout(timeoutMs)
        try {
            emit(scope, cacheKey, 'fetching', null)
            // 用户配置的图床优先；未配置时只走官方 i.pximg.net。
            const headers = { ...pixivAppHeaders(), Referer: PIXIV_REFERER, ...request.headers }
            let response: Response | null = null
            let lastError: unknown = null
            for (const candidate of pixivImageCandidates(url, options.imageHost?.() ?? '')) {
                try {
                    const attempt = await fetcher(candidate, {
                        headers,
                        signal: attemptSignal(),
                    })
                    if (attempt.ok) {
                        response = attempt
                        break
                    }
                    lastError = new Error(
                        `图片下载失败：HTTP ${String(attempt.status)}（${partition} ${candidate}）`,
                    )
                    await attempt.body?.cancel().catch(() => {})
                    // 原图文件名可能不是 jpg：详情偶尔给出旧地址，按常见扩展名再试一次。
                    if (attempt.status === 404 && partition === 'original') {
                        for (const alternative of alternativeExtensions(candidate)) {
                            const retry = await fetcher(alternative, {
                                headers,
                                signal: attemptSignal(),
                            })
                            if (retry.ok) {
                                response = retry
                                break
                            }
                            lastError = new Error(
                                `图片下载失败：HTTP ${String(retry.status)}（original ${alternative}）`,
                            )
                            await retry.body?.cancel().catch(() => {})
                        }
                        if (response) {
                            break
                        }
                    }
                } catch (error) {
                    lastError = error
                }
            }
            if (!response) {
                // 每个候选失败时都已把地址与状态码写进 lastError，这里直接抛它。
                throw lastError instanceof Error ? lastError : new Error('图片下载失败')
            }
            let receivedBytes = 0
            let totalBytes: number | null = null
            let lastProgressAt = 0
            let lastProgressValue = -1
            const buffer = await readLimited(response, maxBytes, (received, total) => {
                receivedBytes = received
                totalBytes = total
                const progress = total === null ? null : Math.min(1, received / total)
                const at = now()
                // 字节事件按时间与进度双阈值节流，避免大图每块都推一次事件。
                if (
                    at - lastProgressAt < 120 &&
                    progress !== null &&
                    Math.abs(progress - lastProgressValue) < 0.01
                ) {
                    return
                }
                lastProgressAt = at
                if (progress !== null) {
                    lastProgressValue = progress
                }
                emit(scope, cacheKey, 'fetching', progress, undefined, received, total)
            })
            if (buffer.length === 0) {
                throw new Error('图片响应为空')
            }
            // 先按响应类型做分区白名单校验：头像/封面也只接受真实图片类型。
            resolveExtension(response.headers.get('content-type') ?? '', partition)
            if (isPackPartition(partition)) {
                // 头像/封面/缩略图统一进 pack：头像 128×128 居中裁剪，封面最大边 512，
                // 缩略图按原始尺寸转 WebP 70；无法解码的上游字节按原样入库，保证可读。
                let encoded: { data: Buffer; width: number; height: number }
                let encodedExt = 'webp'
                if (partition === 'original') {
                    // 原图按上游字节原样入库，保留 PNG/JPEG 的完整质量。
                    encoded = { data: buffer, width: 0, height: 0 }
                    encodedExt = resolveExtension(
                        response.headers.get('content-type') ?? '',
                        partition,
                    )
                } else {
                    try {
                        encoded = await encodeProfileImageOffthread(partition, buffer)
                    } catch {
                        encoded = { data: buffer, width: 0, height: 0 }
                        encodedExt = resolveExtension(
                            response.headers.get('content-type') ?? '',
                            partition,
                        )
                    }
                }
                if (encoded.data.length > quota) {
                    throw new Error('资料图片编码后超过该分区缓存配额')
                }
                const profileDir = packDirOf(partition)
                const item = await putProfileImage({
                    profileDir,
                    kind: partition,
                    key: cacheKey,
                    data: encoded.data,
                    width: encoded.width,
                    height: encoded.height,
                    fetchedAt: options.now ? options.now() : Date.now(),
                    // 下载热路径延迟合并刷盘；随后的配额检查会先 flush 再按需重写。
                    deferFlush: true,
                })
                const entry: PixivImageCacheEntry = {
                    cacheKey,
                    path: profilePackPath(profileDir, partition),
                    partition,
                    ext: encodedExt,
                    bytes: item.bytes,
                    hit: false,
                    urlKey: partition + '/' + cacheKey,
                    width: encoded.width,
                    height: encoded.height,
                }
                indexEntry(entry, url, false)
                emit(scope, cacheKey, 'decoding', 1, undefined, receivedBytes, totalBytes)
                await enforceProfileQuota(profileDir, partition, quota, cacheKey)
                emit(scope, cacheKey, 'done', 1, undefined, receivedBytes, totalBytes)
                return entry
            }
            const fileName =
                cacheKey +
                '.' +
                resolveExtension(response.headers.get('content-type') ?? '', partition)
            const entry = await withPartitionLock(partition, async () => {
                const written = await writeAtomic(partition, fileName, buffer)
                indexEntry(written, url, false)
                emit(scope, cacheKey, 'decoding', 1, undefined, receivedBytes, totalBytes)
                await evictPartitionAsync(partition, fileName)
                return written
            })
            emit(scope, cacheKey, 'done', 1, undefined, receivedBytes, totalBytes)
            return entry
        } catch (error) {
            const reason = describeFetchFailure(error, timeoutMs)
            emit(scope, cacheKey, 'failed', null, reason)
            throw new Error(reason)
        } finally {
            releaseSlot()
        }
    }

    /** 同键在途下载合并：列表与查看器同时请求同一张图时只回源一次。 */
    const inflightFetches = new Map<string, Promise<PixivImageCacheEntry>>()
    /** 限流/超时失败短负缓存：避免同一失效地址在短时间反复回源放大 429。 */
    const failedFetches = new Map<string, { at: number; reason: string }>()
    /** 失败负缓存 TTL：与 ensure 判定窗口一致。 */
    const failedFetchTtlMs = 5_000
    /** 失败负缓存条目上限：长期浏览大量失效地址时防止无限增长。 */
    const failedFetchMaxEntries = 256

    /**
     * 清理过期或在容量上限外的失败负缓存条目。
     *
     * @returns 无
     */
    function pruneFailedFetches(): void {
        if (failedFetches.size <= failedFetchMaxEntries) {
            return
        }
        const current = now()
        for (const [key, entry] of failedFetches) {
            if (current - entry.at >= failedFetchTtlMs) {
                failedFetches.delete(key)
            }
        }
        while (failedFetches.size > failedFetchMaxEntries) {
            const oldest = failedFetches.keys().next().value
            if (oldest === undefined) {
                return
            }
            failedFetches.delete(oldest)
        }
    }

    /**
     * 确保图片在本地：命中直接返回，未命中则合并同键下载请求。
     *
     * @param request 取图参数
     * @returns 缓存条目
     */
    async function ensure(request: EnsurePixivImageOptions): Promise<PixivImageCacheEntry> {
        const url = normalizeUrl(request.url, suffixes)
        const partition = request.partition
        const cacheKey = pixivImageCacheKey(url)
        const probed = await locateAsync(partition, cacheKey)
        if (probed) {
            const touched = indexEntry(probed, url, true)
            if (touched && isPackPartition(partition)) {
                touchProfileImage(packDirOf(partition), partition, cacheKey)
            }
            return probed
        }
        if (request.onlyCached === true) {
            throw new Error(`本地未缓存：${cacheKey}`)
        }
        const flightKey = `${partition}/${cacheKey}`
        const at = now()
        const recentFailure = failedFetches.get(flightKey)
        if (recentFailure) {
            if (at - recentFailure.at < failedFetchTtlMs) {
                throw new Error(recentFailure.reason)
            }
            failedFetches.delete(flightKey)
        }
        const existing = inflightFetches.get(flightKey)
        if (existing) {
            return existing
        }
        const pending = ensureInternal(request)
            .then((entry) => {
                failedFetches.delete(flightKey)
                return entry
            })
            .catch((error: unknown) => {
                const message = error instanceof Error ? error.message : String(error)
                if (/429|限流|超时|timeout|abort/i.test(message)) {
                    failedFetches.set(flightKey, { at: now(), reason: message })
                    pruneFailedFetches()
                }
                throw error
            })
            .finally(() => {
                if (inflightFetches.get(flightKey) === pending) {
                    inflightFetches.delete(flightKey)
                }
            })
        inflightFetches.set(flightKey, pending)
        return pending
    }

    /**
     * 读取缓存文件内容。
     *
     * @param entry 缓存条目
     * @returns 文件字节
     * @throws {Error} 文件已被淘汰或读取失败时抛出
     */
    async function read(entry: PixivImageCacheEntry): Promise<Buffer> {
        if (isPackPartition(entry.partition)) {
            const bytes = await readProfileImage(
                packDirOf(entry.partition),
                entry.partition,
                entry.cacheKey,
            )
            if (!bytes) {
                throw new Error('头像/封面缓存不可读')
            }
            return bytes
        }
        return readFile(entry.path)
    }

    /**
     * 触发一次分包 LRU 淘汰。
     *
     * @returns 删除的文件数
     */
    async function enforceQuota(): Promise<number> {
        let removed = 0
        for (const partition of PIXIV_IMAGE_PARTITIONS) {
            if (isPackPartition(partition)) {
                removed += await enforceProfileQuota(
                    packDirOf(partition),
                    partition,
                    quotaOf(partition),
                )
                continue
            }
            removed += await evictPartitionAsync(partition)
        }
        return removed
    }

    /**
     * 统计各分区占用。
     *
     * @returns 四个分区的统计
     */
    async function stats(): Promise<PixivImagePartitionStats[]> {
        const result: PixivImagePartitionStats[] = []
        for (const partition of PIXIV_IMAGE_PARTITIONS) {
            if (isPackPartition(partition)) {
                const profileStats = profilePackStats(packDirOf(partition), partition)
                // 旧版本落成单文件的头像/封面可能还留在这两个目录，统计一并算进去。
                const legacyFiles = await listFilesAsync(partition)
                let legacyBytes = 0
                for (const file of legacyFiles) {
                    legacyBytes += file.bytes
                }
                result.push({
                    partition,
                    entries: profileStats.entries + legacyFiles.length,
                    bytes: profileStats.bytes + legacyBytes,
                    quotaBytes: quotaOf(partition),
                })
                continue
            }
            const files = await listFilesAsync(partition)
            let bytes = 0
            for (const file of files) {
                bytes += file.bytes
            }
            result.push({
                partition,
                entries: files.length,
                bytes,
                quotaBytes: quotaOf(partition),
            })
        }
        return result
    }

    /**
     * 删除单个地址的缓存文件。
     *
     * 刷新单张图只应让它自己失效：整分区清理会把该档全部缓存打掉并引发回源风暴。
     *
     * @param partition 分区
     * @param url 远程地址
     * @returns 删除的字节数，未缓存时为 0
     */
    async function remove(partition: PixivImagePartition, url: string): Promise<number> {
        const entry = await locateAsync(partition, pixivImageCacheKey(normalizeUrl(url, suffixes)))
        if (!entry) {
            return 0
        }
        try {
            if (isPackPartition(partition)) {
                await removeProfileImages(packDirOf(partition), partition, [entry.cacheKey])
            } else {
                await unlinkAsync(entry.path)
            }
            options.database
                ?.prepare('DELETE FROM pixiv_image_cache WHERE cache_key = ?')
                .run(entry.cacheKey)
            return entry.bytes
        } catch {
            return 0
        }
    }

    /**
     * 按分区整目录删除。
     *
     * @param partitions 要清理的分区，缺省为全部
     * @returns 删除的字节数
     */
    async function clear(
        partitions: readonly PixivImagePartition[] = PIXIV_IMAGE_PARTITIONS,
    ): Promise<number> {
        let removed = 0
        for (const partition of partitions) {
            if (isPackPartition(partition)) {
                // 旧版本可能把头像/封面落成单文件，清理时一并删除目录。
                for (const file of await listFilesAsync(partition)) {
                    removed += file.bytes
                }
                await rmAsync(partitionDir(partition), { recursive: true, force: true })
                const profileStats = profilePackStats(packDirOf(partition), partition)
                removed += profileStats.bytes
                clearProfilePack(packDirOf(partition), partition)
            } else {
                for (const file of await listFilesAsync(partition)) {
                    removed += file.bytes
                }
                await rmAsync(partitionDir(partition), { recursive: true, force: true })
            }
            options.database
                ?.prepare('DELETE FROM pixiv_image_cache WHERE partition = ?')
                .run(partition)
        }
        return removed
    }

    return {
        dataDir,
        rootDir,
        partitionDir,
        probe,
        ensure,
        read,
        enforceQuota,
        stats,
        remove,
        clear,
    }
}
