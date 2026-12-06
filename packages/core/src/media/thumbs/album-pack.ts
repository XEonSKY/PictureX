import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspectLocalFile, isLocalFileReady, readLocalFileSafely } from '../local-file'
import { appendThumb, readThumb, thumbPackMagic } from './pack'

/** 相册缩略图索引格式版本。 */
const albumThumbIndexVersion = 1

/** 相册缩略图索引中的单条记录。 */
interface AlbumThumbIndexItem {
    /** 数据在 pack 中的起始偏移 */
    offset: number
    /** 数据长度 */
    length: number
    /** CRC32 校验值 */
    crc32: number
    /** 生成时的内容指纹，用于判断是否过期 */
    fingerprint: string
    /** 写入时间戳（毫秒） */
    updatedAt: number
}

/** 相册缩略图索引文件结构。 */
interface AlbumThumbIndex {
    /** 格式版本 */
    version: number
    /** 以资产序号为键的条目表 */
    items: Record<string, AlbumThumbIndexItem>
}

/** 索引缓存项，附带文件物理版本用于失效判断。 */
interface AlbumThumbIndexCacheEntry {
    /** 索引文件字节数 */
    size: number
    /** 索引文件最后修改时间（毫秒） */
    mtimeMs: number
    /** 已解析的索引 */
    index: AlbumThumbIndex
}

/** 相册携带的 64 档缩略图统计。 */
export interface AlbumThumbStats {
    /** 索引中的条目数 */
    readonly entries: number
    /** pack 文件字节数 */
    readonly bytes: number
}

/** 写入相册携带缩略图的参数。 */
export interface PutAlbumThumbOptions {
    /** 相册根目录 */
    readonly albumRoot: string
    /** 资产序号 */
    readonly seq: number
    /** 缩略图字节 */
    readonly data: Buffer
    /** 内容指纹，用于判断该条目是否仍然对应当前原图 */
    readonly fingerprint: string
    /** 当前时间，便于测试 */
    readonly now?: number
}

/**
 * 进程内索引缓存，按文件 mtime 与字节数判失效。
 *
 * 缩略图读取位于协议热路径，反复解析同一个 JSON 文件会放大 CPU 开销；
 * 写入方用临时文件 + 原子改名替换索引，改名后 mtime 与字节数必然变化，
 * 因此缓存不会读到旧内容。
 */
const indexCache = new Map<string, AlbumThumbIndexCacheEntry>()

/**
 * 待写索引条目，按索引文件路径分组。
 *
 * 每写一张 64 档就重写整个索引是 O(n²) 的字节写入，万张相册会拖慢导入；
 * 这里合并到一定条数（或调用 {@link flushAlbumThumbIndex}）再落盘一次。
 * 进程异常退出时最多丢失未刷盘的若干条索引，对应缩略图按「未生成」处理，
 * 由下次分析补齐，不影响原图与本地缓存。
 */
const pendingIndex = new Map<string, Map<string, AlbumThumbIndexItem>>()

/** 待刷盘条目总数。 */
let pendingCount = 0

/** 触发自动刷盘的待写条数。 */
const flushThreshold = 16

/**
 * 计算相册根下的缩略图目录。
 *
 * @param albumRoot 相册根目录
 * @returns `<相册根>/thumbs` 绝对路径
 */
export function albumThumbDir(albumRoot: string): string {
    return join(albumRoot, '.px', 'thumbs')
}

/**
 * 计算相册携带的 64 档缩略图 pack 路径。
 *
 * @param albumRoot 相册根目录
 * @returns `<相册根>/thumbs/tiny.pack` 绝对路径
 */
export function albumThumbPackPath(albumRoot: string): string {
    return join(albumThumbDir(albumRoot), 'tiny.pack')
}

/**
 * 计算相册携带的 64 档缩略图索引路径。
 *
 * @param albumRoot 相册根目录
 * @returns `<相册根>/thumbs/tiny.index.json` 绝对路径
 */
export function albumThumbIndexPath(albumRoot: string): string {
    return join(albumThumbDir(albumRoot), 'tiny.index.json')
}

/**
 * 把任意值收敛为合法的索引条目。
 *
 * @param raw 原始条目
 * @returns 合法条目；字段不合法时为 null
 */
function normalizeItem(raw: unknown): AlbumThumbIndexItem | null {
    if (!raw || typeof raw !== 'object') {
        return null
    }
    const item = raw as Record<string, unknown>
    const { offset, length, crc32, fingerprint, updatedAt } = item
    if (
        typeof offset !== 'number' ||
        typeof length !== 'number' ||
        typeof crc32 !== 'number' ||
        !Number.isInteger(offset) ||
        !Number.isInteger(length) ||
        !Number.isInteger(crc32) ||
        offset < 0 ||
        length <= 0
    ) {
        return null
    }
    return {
        offset,
        length,
        crc32,
        fingerprint: typeof fingerprint === 'string' ? fingerprint : '',
        updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    }
}

/**
 * 读取并解析索引文件，缺失或损坏时返回 null。
 *
 * 命中进程内缓存时直接复用；不缓存解析失败结果，避免一次瞬时损坏让后续
 * 读取永久失败。索引里单条不合法只丢弃该条，不影响其它资产。
 *
 * @param indexPath 索引文件绝对路径
 * @returns 索引；文件缺失、JSON 非法或版本不符时为 null
 */
function loadIndex(indexPath: string): AlbumThumbIndex | null {
    const inspection = inspectLocalFile(indexPath, { minBytes: 2 })
    if (inspection.state !== 'ready') {
        indexCache.delete(indexPath)
        return null
    }
    const cached = indexCache.get(indexPath)
    if (cached && cached.size === inspection.size && cached.mtimeMs === inspection.mtimeMs) {
        return cached.index
    }
    const text = readLocalFileSafely(indexPath)
    if (!text) {
        indexCache.delete(indexPath)
        return null
    }
    let raw: unknown
    try {
        raw = JSON.parse(text.toString('utf8')) as unknown
    } catch {
        return null
    }
    if (!raw || typeof raw !== 'object') {
        return null
    }
    const source = raw as { version?: unknown; items?: unknown }
    if (source.version !== albumThumbIndexVersion) {
        return null
    }
    if (!source.items || typeof source.items !== 'object') {
        return null
    }
    const items: Record<string, AlbumThumbIndexItem> = {}
    for (const [key, value] of Object.entries(source.items as Record<string, unknown>)) {
        const item = normalizeItem(value)
        if (item) {
            items[key] = item
        }
    }
    const index: AlbumThumbIndex = { version: albumThumbIndexVersion, items }
    indexCache.set(indexPath, { size: inspection.size, mtimeMs: inspection.mtimeMs, index })
    return index
}

/**
 * 原子写入索引文件。
 *
 * 先写 `.tmp` 再改名替换，读取方永远看到完整 JSON；写入成功后同步刷新
 * 进程内缓存，避免下一次读取再解析一遍。
 *
 * @param indexPath 索引文件绝对路径
 * @param index 待写入索引
 * @returns 无
 * @throws {Error} 写文件或改名失败时抛出
 */
function writeIndexAtomic(indexPath: string, index: AlbumThumbIndex): void {
    const temporary = `${indexPath}.tmp`
    writeFileSync(temporary, `${JSON.stringify(index)}\n`)
    renameSync(temporary, indexPath)
    const stats = statSync(indexPath)
    indexCache.set(indexPath, { size: stats.size, mtimeMs: stats.mtimeMs, index })
}

/**
 * 把 64 档缩略图写入相册根，使其随相册一起拷贝。
 *
 * 字节追加到 `thumbs/tiny.pack`，索引覆盖式写回 `thumbs/tiny.index.json`。
 * 同一序号重复写入时以新条目为准，旧字节留在 pack 中由后续回收处理，
 * 本函数不做压缩，避免每次导入都重写整个 pack。
 *
 * @param options 写入参数
 * @returns 无
 * @throws {Error} 相册根不存在、目录创建、pack 追加或索引写入失败时抛出
 */
export function putAlbumThumb(options: PutAlbumThumbOptions): void {
    // 相册根可能已被移动或卸载，此时不能新建目录，否则会留下无主的 thumbs 目录。
    if (!existsSync(options.albumRoot)) {
        throw new Error(`相册根不存在：${options.albumRoot}`)
    }
    mkdirSync(albumThumbDir(options.albumRoot), { recursive: true })
    const entry = appendThumb(albumThumbPackPath(options.albumRoot), options.data)
    const indexPath = albumThumbIndexPath(options.albumRoot)
    let buffered = pendingIndex.get(indexPath)
    if (!buffered) {
        buffered = new Map<string, AlbumThumbIndexItem>()
        pendingIndex.set(indexPath, buffered)
    }
    buffered.set(String(options.seq), {
        offset: entry.offset,
        length: entry.length,
        crc32: entry.crc32,
        fingerprint: options.fingerprint,
        updatedAt: options.now ?? Date.now(),
    })
    pendingCount += 1
    if (pendingCount >= flushThreshold) {
        flushAlbumThumbIndex()
    }
}

/**
 * 把待写索引条目合并落盘。
 *
 * 分析任务结束时应当调用一次，确保最后不足阈值的条目也写进索引；
 * 同一索引文件只做一次读取 + 一次原子写。
 *
 * @param albumRoot 相册根目录；省略时刷新全部待写索引
 * @returns 实际刷盘的条目数
 */
export function flushAlbumThumbIndex(albumRoot?: string): number {
    const targets =
        albumRoot === undefined
            ? [...pendingIndex.keys()]
            : [albumThumbIndexPath(albumRoot)].filter((path) => pendingIndex.has(path))
    let flushed = 0
    for (const indexPath of targets) {
        const buffered = pendingIndex.get(indexPath)
        if (!buffered || buffered.size === 0) {
            pendingIndex.delete(indexPath)
            continue
        }
        const current = loadIndex(indexPath)
        const items: Record<string, AlbumThumbIndexItem> = { ...(current?.items ?? {}) }
        for (const [seq, item] of buffered) {
            items[seq] = item
        }
        pendingIndex.delete(indexPath)
        flushed += buffered.size
        pendingCount = Math.max(0, pendingCount - buffered.size)
        writeIndexAtomic(indexPath, { version: albumThumbIndexVersion, items })
    }
    return flushed
}

/**
 * 从相册根读取 64 档缩略图。
 *
 * 索引缺失、条目越界、CRC 校验失败或指纹不符时一律返回 null，不向调用方抛错：
 * 相册可能被其它设备改写或拷到只读介质，读取失败应降级为空白占位而不是报错。
 *
 * @param albumRoot 相册根目录
 * @param seq 资产序号
 * @param fingerprint 期望的内容指纹；省略表示不校验
 * @returns 缩略图字节；不可读时为 null
 */
export function readAlbumThumb(
    albumRoot: string,
    seq: number,
    fingerprint?: string,
): Buffer | null {
    const indexPath = albumThumbIndexPath(albumRoot)
    // 索引文件存在但解析失败说明被外部改坏，按不可信处理；文件不存在则只可能是
    // 本进程刚写入、尚未刷盘的条目，此时直接查待写缓冲。
    const hasIndexFile = existsSync(indexPath)
    const index = hasIndexFile ? loadIndex(indexPath) : null
    if (hasIndexFile && !index) {
        return null
    }
    const item = index?.items[String(seq)] ?? pendingIndex.get(indexPath)?.get(String(seq))
    if (!item) {
        return null
    }
    if (fingerprint !== undefined && item.fingerprint !== fingerprint) {
        return null
    }
    const packPath = albumThumbPackPath(albumRoot)
    if (
        !isLocalFileReady(packPath, {
            minBytes: thumbPackMagic.length + 1,
            magic: thumbPackMagic,
        })
    ) {
        return null
    }
    try {
        return readThumb(packPath, item)
    } catch {
        return null
    }
}

/**
 * 统计相册携带的 64 档缩略图规模，用于诊断与容量展示。
 *
 * @param albumRoot 相册根目录
 * @returns 条目数与 pack 字节数；文件缺失时均为 0
 */
export function albumThumbStats(albumRoot: string): AlbumThumbStats {
    const indexPath = albumThumbIndexPath(albumRoot)
    const index = loadIndex(indexPath)
    const pending = pendingIndex.get(indexPath)
    const entries = new Set<string>([
        ...Object.keys(index?.items ?? {}),
        ...(pending ? [...pending.keys()] : []),
    ])
    const inspection = inspectLocalFile(albumThumbPackPath(albumRoot), {
        minBytes: thumbPackMagic.length + 1,
        magic: thumbPackMagic,
    })
    return { entries: entries.size, bytes: inspection.state === 'ready' ? inspection.size : 0 }
}
