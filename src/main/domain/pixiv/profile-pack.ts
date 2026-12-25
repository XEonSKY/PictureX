import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import {
    appendThumb,
    readThumb,
    rewriteThumbPack,
    thumbPackMagic,
    type ThumbEntry,
} from '../../data/media/thumbs/pack'
import { loadSharp } from '../../data/media/image'
import { pixivDataDir, pixivProfileDir } from './paths'
import { fromUnixSeconds, nowSeconds, toUnixSeconds } from '../../data/util/time'

/** Pixiv 资料图片种类：作者头像与标签/作者封面。 */
export type ProfileImageKind = 'avatar' | 'cover' | 'thumb' | 'large' | 'original'

/** 资料图片 pack 固定使用与缩略图 pack 相同的魔数、长度前缀与 CRC32 布局。 */
const profilePackMagic = thumbPackMagic

/** 索引格式版本；不兼容的旧索引按「没有条目」处理，图片由下次补图重建。 */
const profileIndexVersion = 1

/** 头像输出边长（1:1 居中裁剪）。 */
export const PROFILE_AVATAR_SIZE = 128

/** 封面输出最大边长；保持比例，不放大。 */
export const PROFILE_COVER_MAX_SIZE = 512

/** 大图输出最大边长（与上游 master1200 对齐）。 */
const PROFILE_LARGE_MAX_SIZE = 1200

/** WebP 编码质量。 */
const PROFILE_WEBP_QUALITY = 70

/** 索引中的单条记录。 */
export interface ProfileIndexItem {
    /** 数据在 pack 中的起始偏移 */
    offset: number
    /** 数据长度 */
    length: number
    /** CRC32 校验值 */
    crc32: number
    /** 编码后像素宽度 */
    width: number
    /** 编码后像素高度 */
    height: number
    /** 编码后的字节数；等于 length */
    bytes: number
    /** 首次抓取时间戳（毫秒） */
    fetchedAt: number
    /** 最近访问时间戳（毫秒），LRU 依据 */
    lastAccess: number
}

/** 索引文件结构。 */
interface ProfileIndex {
    /** 格式版本 */
    version: number
    /** 以缓存键（URL 摘要）为键的条目表 */
    items: Record<string, ProfileIndexItem>
}

/** 索引进程内缓存。 */
interface ProfileIndexCacheEntry {
    /** 索引库文件戳（字节数:修改时间） */
    stamp: string
    /** 解析结果；索引行不存在时为 null */
    index: ProfileIndex | null
}

/** 进程内索引缓存；引擎与主进程同进程写入，写入路径负责同步更新缓存。 */
const indexCache = new Map<string, ProfileIndexCacheEntry>()

/** 索引缓存条目上限：防止长会话切换大量相册/数据目录时 Map 无界增长。 */
const maxIndexCacheEntries = 64

/**
 * 写入进程内索引缓存并淘汰最旧条目。
 *
 * @param indexPath 索引路径
 * @param entry 缓存项
 * @returns 无
 */
function rememberIndex(indexPath: string, entry: ProfileIndexCacheEntry): void {
    if (!indexCache.has(indexPath)) {
        while (indexCache.size >= maxIndexCacheEntries) {
            const oldest = indexCache.keys().next().value
            if (oldest === undefined) {
                break
            }
            indexCache.delete(oldest)
        }
    }
    indexCache.set(indexPath, entry)
}

/** 待写索引条目，按索引文件路径分组。 */
const pendingIndex = new Map<string, Map<string, ProfileIndexItem>>()

/** 待写索引对应的目录与种类，避免从路径反解。 */
const pendingTargets = new Map<string, { dir: string; kind: ProfileImageKind }>()

/** 触发自动刷盘的待写条数。 */
const flushThreshold = 16

/** 延迟刷盘定时器；把连续写入合并为一次索引落盘。 */
let flushTimer: ReturnType<typeof setTimeout> | null = null

/** 延迟刷盘等待时间（毫秒）。 */
const flushDelayMs = 400

/**
 * 安排一次延迟刷盘，把短时间内的多条索引写入合并为一次落盘。
 *
 * @returns 无
 */
function scheduleProfileIndexFlush(): void {
    if (flushTimer !== null) {
        return
    }
    flushTimer = setTimeout(() => {
        flushTimer = null
        flushProfileIndex()
    }, flushDelayMs)
    flushTimer.unref?.()
}

/** 单条索引最大长度，防御损坏索引里出现超大 offset/length。 */
const maxEntryLength = 64 * 1024 * 1024

/** 解析后的资料图片 pack 请求。 */
export interface ProfileCacheTarget {
    /** 头像或封面 */
    readonly kind: ProfileImageKind
    /** 缓存键（URL 摘要） */
    readonly cacheKey: string
}

/**
 * 判断缓存键是否指向资料图片 pack。
 *
 * 格式固定为 profile/<avatar|cover>/<缓存键> 或 thumb/<缓存键>；键的合法性已由签名校验兜住，
 * 这里只负责拆分种类与键，非法形态返回 null。
 *
 * @param key 已通过签名校验的缓存键
 * @returns 资料图片目标；不是该形态时为 null
 */
export function parseProfileCacheKey(key: string): ProfileCacheTarget | null {
    const segments = key.split('/')
    if (segments.length === 2) {
        const kindName = segments[0]
        const cacheKey = segments[1]
        if (
            (kindName === 'thumb' ||
                kindName === 'large' ||
                kindName === 'original' ||
                kindName === 'avatar' ||
                kindName === 'cover') &&
            cacheKey &&
            cacheKey.length > 0
        ) {
            return { kind: kindName, cacheKey }
        }
        return null
    }
    if (segments.length !== 3 || segments[0] !== 'profile') {
        return null
    }
    const kind = segments[1]
    const cacheKey = segments[2]
    if (
        (kind !== 'avatar' && kind !== 'cover' && kind !== 'thumb') ||
        !cacheKey ||
        cacheKey.length === 0
    ) {
        return null
    }
    return { kind, cacheKey }
}

/**
 * 返回资料图片目录。
 *
 * @param dataDir 引擎数据目录
 * @returns dataDir/cache/pixiv/profile 绝对路径
 */
export function profileImageDir(dataDir: string): string {
    return pixivProfileDir(dataDir)
}

/**
 * 按图片种类返回 pack 所在目录。
 *
 * 头像/封面在 profile 目录，中图/大图在 thumbs 目录，原图在 original 目录；
 * 三个目录都直接位于模块数据目录下。
 *
 * @param dataDir 引擎数据目录
 * @param kind 图片种类
 * @returns pack 目录绝对路径
 */
export function profilePackDirFor(dataDir: string, kind: ProfileImageKind): string {
    if (kind === 'avatar' || kind === 'cover') {
        return pixivProfileDir(dataDir)
    }
    if (kind === 'original') {
        return join(pixivDataDir(dataDir), 'original')
    }
    return join(pixivDataDir(dataDir), 'thumbs')
}

/**
 * 返回资料图片 pack 路径。
 *
 * @param profileDir profileImageDir 的结果
 * @param kind 图片种类
 * @returns pack 绝对路径
 */
export function profilePackPath(profileDir: string, kind: ProfileImageKind): string {
    // 中图沿用 thumb 分区的语义，但 pack 文件按尺寸命名，和「原图 / 大图 / 中图」一致。
    const file = kind === 'thumb' ? 'medium' : kind
    return join(profileDir, file + '.pack')
}

/**
 * 返回资料图片索引的逻辑键。
 *
 * 索引已存进同目录的 SQLite（`profile-index.db`），这里只提供稳定键，
 * 供待写队列与内存缓存使用。
 *
 * @param profileDir profileImageDir 的结果
 * @param kind 图片种类
 * @returns 逻辑键
 */
function profileIndexPath(profileDir: string, kind: ProfileImageKind): string {
    return join(profileDir, kind) + '.index'
}

/**
 * 把任意值收敛为合法索引条目。
 *
 * @param raw 原始值
 * @returns 合法条目；字段不合法时为 null
 */
function normalizeItem(raw: unknown): ProfileIndexItem | null {
    if (!raw || typeof raw !== 'object') {
        return null
    }
    const item = raw as Record<string, unknown>
    const offset = item['offset']
    const length = item['length']
    const crc32 = item['crc32']
    if (
        typeof offset !== 'number' ||
        typeof length !== 'number' ||
        typeof crc32 !== 'number' ||
        !Number.isInteger(offset) ||
        !Number.isInteger(length) ||
        !Number.isInteger(crc32) ||
        offset < profilePackMagic.length ||
        length <= 0 ||
        length > maxEntryLength
    ) {
        return null
    }
    const width = typeof item['width'] === 'number' ? item['width'] : 0
    const height = typeof item['height'] === 'number' ? item['height'] : 0
    const bytes = typeof item['bytes'] === 'number' ? item['bytes'] : length
    const fetchedAt = typeof item['fetchedAt'] === 'number' ? item['fetchedAt'] : 0
    const lastAccess = typeof item['lastAccess'] === 'number' ? item['lastAccess'] : fetchedAt
    return {
        offset,
        length,
        crc32,
        width: Number.isFinite(width) && width > 0 ? width : 0,
        height: Number.isFinite(height) && height > 0 ? height : 0,
        bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : length,
        fetchedAt: Number.isFinite(fetchedAt) ? fromUnixSeconds(toUnixSeconds(fetchedAt)) : 0,
        lastAccess: Number.isFinite(lastAccess) ? fromUnixSeconds(toUnixSeconds(lastAccess)) : 0,
    }
}

/** 索引库文件名。 */
const indexDbFile = 'profile-index.db'

/**
 * 打开（或复用）资料图片索引库。
 *
 * @param profileDir 资料图片目录
 * @returns 数据库连接
 */
function openIndexDb(profileDir: string): DatabaseSync {
    mkdirSync(profileDir, { recursive: true })
    const db = new DatabaseSync(join(profileDir, indexDbFile))
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = DELETE')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(
        `CREATE TABLE IF NOT EXISTS profile_index (
            kind TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        )`,
    )
    db.exec(
        `UPDATE profile_index SET updated_at = CAST(updated_at / 1000 AS INTEGER)
         WHERE updated_at > 100000000000`,
    )
    return db
}

/**
 * 读取并解析索引。
 *
 * 记录缺失、JSON 非法或版本不符时返回 null；单条不合法只丢弃该条。
 * 引擎与主进程已合并为同一进程，缓存由本模块的写入路径维护，命中路径不再每次 statSync。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @returns 索引；不可用时为 null
 */
function loadIndex(profileDir: string, kind: ProfileImageKind): ProfileIndex | null {
    const indexPath = profileIndexPath(profileDir, kind)
    const cached = indexCache.get(indexPath)
    if (cached) {
        return cached.index
    }
    /** 把尚未落盘的待写条目合并进读到的索引，保证延迟刷盘期间命中路径仍能看到最新条目。 */
    const withPending = (index: ProfileIndex | null): ProfileIndex | null => {
        const pending = pendingIndex.get(indexPath)
        if (!pending || pending.size === 0) {
            return index
        }
        const merged: ProfileIndex = {
            version: profileIndexVersion,
            items: { ...(index?.items ?? {}) },
        }
        for (const [key, item] of pending) {
            merged.items[key] = item
        }
        rememberIndex(indexPath, { stamp: 'memory', index: merged })
        return merged
    }
    let text: string | undefined
    let db: DatabaseSync | null = null
    try {
        db = openIndexDb(profileDir)
        const row = db.prepare('SELECT value FROM profile_index WHERE kind = ?').get(kind) as
            { value: string } | undefined
        text = row?.value
    } catch {
        return withPending(null)
    } finally {
        db?.close()
    }
    if (text === undefined) {
        return withPending(null)
    }
    let raw: unknown
    try {
        raw = JSON.parse(text) as unknown
    } catch {
        return withPending(null)
    }
    if (!raw || typeof raw !== 'object') {
        return withPending(null)
    }
    const source = raw as { version?: unknown; items?: unknown }
    if (source.version !== profileIndexVersion) {
        return withPending(null)
    }
    if (!source.items || typeof source.items !== 'object') {
        return withPending(null)
    }
    const items: Record<string, ProfileIndexItem> = {}
    for (const [key, value] of Object.entries(source.items as Record<string, unknown>)) {
        const item = normalizeItem(value)
        if (item) {
            items[key] = item
        }
    }
    const index: ProfileIndex = { version: profileIndexVersion, items }
    const merged = withPending(index)
    if (merged === index) {
        rememberIndex(indexPath, { stamp: 'memory', index })
    }
    return merged
}

/**
 * 写入索引（SQLite 覆盖式更新）。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param index 待写入索引
 * @returns 无
 * @throws {Error} 目录或数据库不可写时抛出
 */
function writeIndexAtomic(profileDir: string, kind: ProfileImageKind, index: ProfileIndex): void {
    const db = openIndexDb(profileDir)
    try {
        const serialized = {
            ...index,
            items: Object.fromEntries(
                Object.entries(index.items).map(([key, item]) => [
                    key,
                    {
                        ...item,
                        fetchedAt: toUnixSeconds(item.fetchedAt),
                        lastAccess: toUnixSeconds(item.lastAccess),
                    },
                ]),
            ),
        }
        db.prepare(
            'INSERT INTO profile_index (kind, value, updated_at) VALUES (?, ?, ?) ' +
                'ON CONFLICT(kind) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(kind, JSON.stringify(serialized), nowSeconds())
    } finally {
        db.close()
    }
    rememberIndex(profileIndexPath(profileDir, kind), { stamp: 'memory', index })
}

/**
 * 把待写索引条目合并落盘。
 *
 * 每张图写入后默认立即刷盘，保证桌面主进程的 pxcache 协议能马上读到；
 * 批量导入可传 deferFlush 并在结束时调用本函数。
 *
 * @param profileDir 资料图片目录；省略时刷新全部待写索引
 * @param kind 图片种类；与 profileDir 同时给出
 * @returns 实际刷盘的条目数
 */
export function flushProfileIndex(profileDir?: string, kind?: ProfileImageKind): number {
    const targets: { dir: string; kind: ProfileImageKind; indexPath: string }[] = []
    if (profileDir !== undefined && kind !== undefined) {
        targets.push({
            dir: profileDir,
            kind,
            indexPath: profileIndexPath(profileDir, kind),
        })
    } else {
        if (flushTimer !== null) {
            clearTimeout(flushTimer)
            flushTimer = null
        }
        for (const [indexPath, target] of pendingTargets) {
            targets.push({ ...target, indexPath })
        }
    }
    let flushed = 0
    for (const target of targets) {
        const buffered = pendingIndex.get(target.indexPath)
        if (!buffered || buffered.size === 0) {
            pendingIndex.delete(target.indexPath)
            pendingTargets.delete(target.indexPath)
            continue
        }
        const current = loadIndex(target.dir, target.kind)
        const items: Record<string, ProfileIndexItem> = { ...(current?.items ?? {}) }
        for (const [key, item] of buffered) {
            items[key] = item
        }
        pendingIndex.delete(target.indexPath)
        pendingTargets.delete(target.indexPath)
        flushed += buffered.size
        writeIndexAtomic(target.dir, target.kind, { version: profileIndexVersion, items })
    }
    return flushed
}

/**
 * 把索引条目写入进程内索引与待写缓冲。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param key 缓存键
 * @param item 索引条目
 * @returns 无
 */
function bufferItem(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
    item: ProfileIndexItem,
): void {
    const indexPath = profileIndexPath(profileDir, kind)
    if (!indexCache.has(indexPath)) {
        // 首次写入时把磁盘上的旧索引装入缓存，避免只保留本次新条目。
        loadIndex(profileDir, kind)
    }
    const cached = indexCache.get(indexPath)
    if (cached) {
        if (!cached.index) {
            cached.index = { version: profileIndexVersion, items: {} }
        }
        cached.index.items[key] = item
    }
    let buffered = pendingIndex.get(indexPath)
    if (!buffered) {
        buffered = new Map<string, ProfileIndexItem>()
        pendingIndex.set(indexPath, buffered)
        pendingTargets.set(indexPath, { dir: profileDir, kind })
    }
    buffered.set(key, item)
}

/**
 * 追加一张已编码的资料图片。
 *
 * 字节追加到 pack，索引覆盖式写回；同一键重复写入时以新条目为准，
 * 旧字节留在 pack 中由配额重写回收。
 *
 * @param options 写入参数
 * @returns 写入的索引条目
 * @throws {Error} 目录创建、pack 追加或索引写入失败时抛出
 */
export async function putProfileImage(options: {
    readonly profileDir: string
    readonly kind: ProfileImageKind
    readonly key: string
    readonly data: Buffer
    readonly width: number
    readonly height: number
    readonly fetchedAt?: number
    readonly lastAccess?: number
    readonly deferFlush?: boolean
}): Promise<ProfileIndexItem> {
    await mkdir(options.profileDir, { recursive: true })
    const entry: ThumbEntry = await appendThumb(
        profilePackPath(options.profileDir, options.kind),
        options.data,
    )
    const now = options.fetchedAt ?? Date.now()
    const item: ProfileIndexItem = {
        offset: entry.offset,
        length: entry.length,
        crc32: entry.crc32,
        width: options.width,
        height: options.height,
        bytes: options.data.length,
        fetchedAt: now,
        lastAccess: options.lastAccess ?? now,
    }
    bufferItem(options.profileDir, options.kind, options.key, item)
    if (options.deferFlush !== true) {
        flushProfileIndex(options.profileDir, options.kind)
    } else {
        const indexPath = profileIndexPath(options.profileDir, options.kind)
        if ((pendingIndex.get(indexPath)?.size ?? 0) >= flushThreshold) {
            flushProfileIndex(options.profileDir, options.kind)
        } else {
            // 未达阈值时安排延迟合并刷盘，避免每张图同步重写整份索引。
            scheduleProfileIndexFlush()
        }
    }
    return item
}

/**
 * 读取索引条目（含尚未落盘的待写条目）。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param key 缓存键
 * @returns 条目；不存在时为 null
 */
export function probeProfileImage(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
): ProfileIndexItem | null {
    const lookup = (): ProfileIndexItem | null =>
        loadIndex(profileDir, kind)?.items[key] ??
        pendingIndex.get(profileIndexPath(profileDir, kind))?.get(key) ??
        null
    let item = lookup()
    if (!item) {
        // 索引缓存可能落后于磁盘（旧版跨进程写入或外部修复）：缺失时丢弃快照重读一次。
        indexCache.delete(profileIndexPath(profileDir, kind))
        item = lookup()
    }
    return item ? { ...item } : null
}

/**
 * 按字节魔数判断图片 MIME。
 *
 * pack 里的中图/大图/头像统一是 WebP，但原图保留上游格式（JPEG/PNG/GIF/MP4），
 * 协议层不能一律回 image/webp，否则浏览器可能拒绝解码。
 *
 * @param bytes 图片字节
 * @returns MIME 类型
 */
export function profileImageMime(bytes: Buffer): string {
    if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF') {
        return 'image/webp'
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        return 'image/jpeg'
    }
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes.toString('latin1', 1, 4) === 'PNG') {
        return 'image/png'
    }
    if (bytes.length >= 3 && bytes.toString('latin1', 0, 3) === 'GIF') {
        return 'image/gif'
    }
    if (bytes.length >= 8 && bytes.toString('latin1', 4, 8) === 'ftyp') {
        return 'video/mp4'
    }
    return 'application/octet-stream'
}

/**
 * 读取资料图片字节并校验 CRC。
 *
 * 索引缺失、条目越界、pack 缺失或 CRC 不匹配时一律返回 null：
 * 调用方据此回退远程地址，不把损坏缓存当成可用图片。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param key 缓存键
 * @returns 图片字节；不可读时为 null
 */
export async function readProfileImage(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
): Promise<Buffer | null> {
    const item = probeProfileImage(profileDir, kind, key)
    if (!item) {
        return null
    }
    const packPath = profilePackPath(profileDir, kind)
    try {
        // pack 缺失/被改写都会在读时抛错，无需先做一次同步 existsSync。
        return await readThumb(packPath, item)
    } catch {
        // pack 被配额重写后旧偏移会失效：清掉快照，下一次读取按新索引重新定位。
        indexCache.delete(profileIndexPath(profileDir, kind))
        return null
    }
}

/**
 * 刷新最近访问时间。
 *
 * 只更新进程内索引与待写缓冲，不立即重写文件；配额重写前会先刷盘。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param key 缓存键
 * @param now 当前时间
 * @returns 是否命中
 */
export function touchProfileImage(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
    now = Date.now(),
): boolean {
    const item = probeProfileImage(profileDir, kind, key)
    if (!item) {
        return false
    }
    bufferItem(profileDir, kind, key, { ...item, lastAccess: now })
    return true
}

/** 资料图片规模。 */
export interface ProfilePackStats {
    /** 索引中的条目数 */
    readonly entries: number
    /** 索引条目累计字节数 */
    readonly bytes: number
}

/**
 * 统计资料图片规模。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @returns 条目数与字节数
 */
export function profilePackStats(profileDir: string, kind: ProfileImageKind): ProfilePackStats {
    const indexPath = profileIndexPath(profileDir, kind)
    const index = loadIndex(profileDir, kind)
    const pending = pendingIndex.get(indexPath)
    const keys = new Set<string>([
        ...Object.keys(index?.items ?? {}),
        ...(pending ? [...pending.keys()] : []),
    ])
    let bytes = 0
    for (const key of keys) {
        const item = pending?.get(key) ?? index?.items[key]
        bytes += item?.bytes ?? 0
    }
    return { entries: keys.size, bytes }
}

/**
 * 按保留条目重写 pack 与索引。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param keep 保留的键与条目
 * @returns 无
 */
async function rewriteProfilePack(
    profileDir: string,
    kind: ProfileImageKind,
    keep: readonly [string, ProfileIndexItem][],
): Promise<void> {
    mkdirSync(profileDir, { recursive: true })
    // 重写会按新的保留集写整份索引：先丢弃同一目标的待写缓冲，避免延迟刷盘用旧偏移覆盖新索引。
    const pendingKey = profileIndexPath(profileDir, kind)
    pendingIndex.delete(pendingKey)
    pendingTargets.delete(pendingKey)
    const packPath = profilePackPath(profileDir, kind)
    const items: Record<string, ProfileIndexItem> = {}
    if (keep.length === 0 || !existsSync(packPath)) {
        if (existsSync(packPath)) {
            writeFileSync(packPath, profilePackMagic)
        }
        writeIndexAtomic(profileDir, kind, { version: profileIndexVersion, items })
        return
    }
    const temporary = packPath + '.' + String(process.pid) + '.tmp'
    const entries: ThumbEntry[] = keep.map((pair) => pair[1])
    try {
        const rewritten = await rewriteThumbPack(packPath, temporary, entries)
        await rename(temporary, packPath)
        for (let index = 0; index < keep.length; index += 1) {
            const pair = keep[index]
            const entry = rewritten[index]
            if (!pair || !entry) {
                continue
            }
            items[pair[0]] = { ...pair[1], ...entry }
        }
        writeIndexAtomic(profileDir, kind, { version: profileIndexVersion, items })
    } catch (error) {
        // 重写或替换失败时清理临时文件，避免遗留半成品（PIX-15）。
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
    }
}

/**
 * 按最近访问时间淘汰，直到占用回到配额内。
 *
 * 同时考虑索引字节与实际 pack 文件长度：覆盖写同一 cacheKey 时旧数据仍占物理空间，
 * 只有索引字节低于配额时也要触发一次重写压缩。`preserveKey` 用于保护刚写入的条目，
 * 避免小配额下把本次请求的图片立即淘汰导致回源循环。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param quotaBytes 配额字节
 * @param preserveKey 需要尽量保留的缓存键
 * @returns 删除的条目数
 */
export async function enforceProfileQuota(
    profileDir: string,
    kind: ProfileImageKind,
    quotaBytes: number,
    preserveKey?: string,
): Promise<number> {
    const index = loadIndex(profileDir, kind)
    if (!index) {
        return 0
    }
    const items = Object.entries(index.items)
    let indexBytes = 0
    for (const pair of items) {
        indexBytes += pair[1].bytes
    }
    const packPath = profilePackPath(profileDir, kind)
    const physicalBytes = existsSync(packPath) ? statSync(packPath).size : 0
    if (indexBytes <= quotaBytes && physicalBytes <= quotaBytes) {
        return 0
    }
    // 淘汰按索引逻辑字节计算；物理体积含 pack 头部/旧覆盖残留，只作为压缩触发条件。
    // 低水位滞后：一次淘汰到配额 80% 以下，避免刚压到配额线后每新增一张都触发整包重写。
    const lowWatermark = Math.max(1, Math.min(quotaBytes, Math.floor(quotaBytes * 0.8)))
    let logicalBytes = indexBytes
    const sorted = [...items].sort((left, right) => left[1].lastAccess - right[1].lastAccess)
    const removed = new Set<string>()
    const removable =
        preserveKey === undefined ? sorted : sorted.filter((pair) => pair[0] !== preserveKey)
    for (const pair of removable) {
        if (logicalBytes <= lowWatermark) {
            break
        }
        removed.add(pair[0])
        logicalBytes -= pair[1].bytes
    }
    // preserve 条目本身超过配额时（极端小配额），只能最后兜底移除它。
    if (logicalBytes > quotaBytes && preserveKey !== undefined && !removed.has(preserveKey)) {
        const preserved = items.find(([key]) => key === preserveKey)
        if (preserved) {
            removed.add(preserved[0])
            logicalBytes -= preserved[1].bytes
        }
    }
    const keep = items.filter((pair) => !removed.has(pair[0]))
    const mustCompact = physicalBytes > quotaBytes || logicalBytes > quotaBytes || removed.size > 0
    if (!mustCompact) {
        return 0
    }
    await rewriteProfilePack(profileDir, kind, keep)
    return removed.size
}

/**
 * 删除指定的资料图片并重写 pack。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @param keys 待删除的缓存键
 * @returns 删除的条目数
 */
export async function removeProfileImages(
    profileDir: string,
    kind: ProfileImageKind,
    keys: readonly string[],
): Promise<number> {
    flushProfileIndex(profileDir, kind)
    const index = loadIndex(profileDir, kind)
    if (!index) {
        return 0
    }
    const removed = new Set(keys.filter((key) => key in index.items))
    if (removed.size === 0) {
        return 0
    }
    const keep = Object.entries(index.items).filter((pair) => !removed.has(pair[0]))
    await rewriteProfilePack(profileDir, kind, keep)
    return removed.size
}

/**
 * 清空某一类资料图片。
 *
 * @param profileDir 资料图片目录
 * @param kind 图片种类
 * @returns 无
 */
export function clearProfilePack(profileDir: string, kind: ProfileImageKind): void {
    mkdirSync(profileDir, { recursive: true })
    const indexPath = profileIndexPath(profileDir, kind)
    pendingIndex.delete(indexPath)
    pendingTargets.delete(indexPath)
    indexCache.delete(indexPath)
    const db = openIndexDb(profileDir)
    try {
        db.prepare('DELETE FROM profile_index WHERE kind = ?').run(kind)
    } finally {
        db.close()
    }
    writeFileSync(profilePackPath(profileDir, kind), profilePackMagic)
}

/** 编码结果。 */
export interface EncodedProfileImage {
    /** WebP 字节 */
    readonly data: Buffer
    /** 输出宽度 */
    readonly width: number
    /** 输出高度 */
    readonly height: number
}

/**
 * 把上游头像/封面统一编码成 WebP。
 *
 * 头像按 1:1 居中裁剪到 128×128；封面保持比例缩到最大边 512，不放大；
 * 作品缩略图保持原始尺寸，只转 WebP 70。
 * 动图（GIF）取第一帧；EXIF 方向在缩放前先旋转校正。
 *
 * @param kind 图片种类
 * @param input 上游原始字节
 * @returns 编码后的 WebP 与尺寸
 * @throws {Error} 图片无法解码或编码失败时抛出
 */
export async function encodeProfileImage(
    kind: ProfileImageKind,
    input: Buffer,
): Promise<EncodedProfileImage> {
    const sharp = await loadSharp()
    const pipeline = sharp(input, { animated: false }).rotate()
    const resized =
        kind === 'thumb'
            ? pipeline.webp({ quality: PROFILE_WEBP_QUALITY })
            : kind === 'large'
              ? pipeline
                    .resize({
                        width: PROFILE_LARGE_MAX_SIZE,
                        height: PROFILE_LARGE_MAX_SIZE,
                        fit: 'inside',
                        withoutEnlargement: true,
                    })
                    .webp({ quality: PROFILE_WEBP_QUALITY })
              : kind === 'avatar'
                ? pipeline
                      .resize(PROFILE_AVATAR_SIZE, PROFILE_AVATAR_SIZE, {
                          fit: 'cover',
                          position: 'attention',
                      })
                      .webp({ quality: PROFILE_WEBP_QUALITY })
                : pipeline
                      .resize({
                          width: PROFILE_COVER_MAX_SIZE,
                          height: PROFILE_COVER_MAX_SIZE,
                          fit: 'inside',
                          withoutEnlargement: true,
                      })
                      .webp({ quality: PROFILE_WEBP_QUALITY })
    const { data, info } = await resized.toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height }
}
