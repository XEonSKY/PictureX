import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { appendThumb, readThumb, thumbPackMagic, type ThumbEntry } from '../thumbs/pack'
import { openSqliteDatabase } from '../../database/sqlite'
import { VIDEO_CACHE_SCHEMA_VERSION, videoCacheSchemaSql } from '../../database/cache-schema'
import { nowSeconds } from '../../util/time'

/** 抽帧包与雪碧图包的缓存表名。 */
export type VideoPackKind = 'frame' | 'sprite'

interface VideoCacheRow extends ThumbEntry {
    part: number
    width: number
    height: number
}

function openVideoCache(dataDir: string) {
    const path = join(dataDir, 'video.cache.db')
    const cached = videoConnections.get(path)
    if (cached) {
        return cached
    }
    const database = openSqliteDatabase(path, {
        schema: videoCacheSchemaSql,
        schemaVersion: VIDEO_CACHE_SCHEMA_VERSION,
        journalMode: 'wal',
    })
    videoConnections.set(path, database)
    return database
}

/** 按数据根缓存的 `video.cache.db` 连接。 */
const videoConnections = new Map<string, ReturnType<typeof openSqliteDatabase>>()
/** 视频帧/雪碧图访问记录：读路径只更新内存，批量刷盘。 */
const dirtyAccesses = new Map<
    string,
    { dataDir: string; kind: VideoPackKind; sourceHash: string; paramKey: string; at: number }
>()
const maxDirtyAccesses = 20_000
const accessFlushIntervalMs = 30_000
const recentProtectionMs = 10 * 60_000
let accessFlushTimer: ReturnType<typeof setInterval> | null = null

function videoAccessKey(
    dataDir: string,
    kind: VideoPackKind,
    sourceHash: string,
    paramKey: string,
): string {
    return `${dataDir}|${kind}|${sourceHash}|${paramKey}`
}

/**
 * 记录一次视频帧/雪碧图访问（仅内存，不写库）。
 *
 * @param dataDir 数据目录
 * @param kind 缓存类型
 * @param sourceHash 源视频哈希
 * @param paramKey 参数键
 * @param now 当前时间
 * @returns 无
 */
export function recordVideoAccess(
    dataDir: string,
    kind: VideoPackKind,
    sourceHash: string,
    paramKey: string,
    now = Date.now(),
): void {
    const key = videoAccessKey(dataDir, kind, sourceHash, paramKey)
    const existing = dirtyAccesses.get(key)
    if (existing) {
        dirtyAccesses.delete(key)
        dirtyAccesses.set(key, { ...existing, at: now })
        return
    }
    dirtyAccesses.set(key, { dataDir, kind, sourceHash, paramKey, at: now })
    while (dirtyAccesses.size > maxDirtyAccesses) {
        const oldest = dirtyAccesses.keys().next().value
        if (oldest === undefined) {
            break
        }
        dirtyAccesses.delete(oldest)
    }
}

/**
 * 生成最近视频访问键集合（`dataDir|kind|sourceHash|paramKey`），供配额/GC 保护。
 *
 * @param now 当前时间
 * @returns 最近访问受保护键集合
 */
export function recentVideoAccessKeys(now = Date.now()): Set<string> {
    const keys = new Set<string>()
    for (const [key, entry] of dirtyAccesses) {
        if (now - entry.at <= recentProtectionMs) {
            keys.add(key)
        }
    }
    return keys
}

/**
 * 关闭全部视频缓存库连接。
 *
 * @returns 无
 */
export function closeAllVideoCacheConnections(): void {
    stopVideoAccessFlush()
    flushVideoAccesses()
    for (const connection of videoConnections.values()) {
        connection.close()
    }
    videoConnections.clear()
}

/**
 * 把内存中的视频缓存访问时间按库批量落盘。
 *
 * @returns 刷新的条目数
 */
export function flushVideoAccesses(limit = maxDirtyAccesses): number {
    if (dirtyAccesses.size === 0) {
        return 0
    }
    const byRoot = new Map<
        string,
        Array<{
            key: string
            dataDir: string
            kind: VideoPackKind
            sourceHash: string
            paramKey: string
            at: number
        }>
    >()
    const pending = [...dirtyAccesses.entries()]
        .sort((left, right) => left[1].at - right[1].at)
        .slice(0, limit)
    for (const [key, item] of pending) {
        const list = byRoot.get(item.dataDir) ?? []
        list.push({ ...item, key })
        byRoot.set(item.dataDir, list)
    }
    let flushed = 0
    for (const [dataDir, items] of byRoot) {
        try {
            const db = openVideoCache(dataDir)
            db.transaction(() => {
                for (const item of items) {
                    db.prepare(
                        `UPDATE ${item.kind} SET last_access = ? WHERE source_hash = ? AND param_key = ?`,
                    ).run(Math.floor(item.at / 1000), item.sourceHash, item.paramKey)
                    dirtyAccesses.delete(item.key)
                    flushed += 1
                }
            })
        } catch {
            // 派生缓存写失败不影响退出。
        }
    }
    return flushed
}

/**
 * 启动周期批量刷盘；定时器不阻止进程退出。
 *
 * @returns 无
 */
export function startVideoAccessFlush(): void {
    if (accessFlushTimer !== null) {
        return
    }
    accessFlushTimer = setInterval(() => {
        flushVideoAccesses()
    }, accessFlushIntervalMs)
    accessFlushTimer.unref?.()
}

/**
 * 停止周期刷盘并把剩余访问记录尽力落库。
 *
 * @returns 无
 */
export function stopVideoAccessFlush(): void {
    if (accessFlushTimer !== null) {
        clearInterval(accessFlushTimer)
        accessFlushTimer = null
    }
    flushVideoAccesses()
}

/**
 * 计算视频抽帧/雪碧图 pack 的绝对路径。
 *
 * @param dataDir 引擎数据目录
 * @param kind 缓存类型
 * @returns `cache/video/frame.pack` 或 `cache/video/sprite.pack`
 */
export function videoPackPath(dataDir: string, kind: VideoPackKind): string {
    return join(dataDir, 'cache', 'video', kind === 'frame' ? 'frame.pack' : 'sprite.pack')
}

/**
 * 把一帧图片或雪碧图追加进 pack 并登记到 `video.cache.db`。
 *
 * @param dataDir 引擎数据目录
 * @param kind 缓存类型
 * @param sourceHash 源视频哈希
 * @param paramKey 参数键（宽度/时间桶或瓦片宽度/帧数）
 * @param data 图片字节
 * @param width 宽度
 * @param height 高度
 * @returns 写入的索引条目
 */
export async function putVideoPackEntry(
    dataDir: string,
    kind: VideoPackKind,
    sourceHash: string,
    paramKey: string,
    data: Buffer,
    width: number,
    height: number,
): Promise<VideoCacheRow> {
    const packPath = videoPackPath(dataDir, kind)
    mkdirSync(join(dataDir, 'cache', 'video'), { recursive: true })
    if (!existsSync(packPath)) {
        writeFileSync(packPath, thumbPackMagic)
    }
    const entry = await appendThumb(packPath, data)
    const now = nowSeconds()
    const db = openVideoCache(dataDir)
    {
        db.prepare(
            `INSERT INTO ${kind} (source_hash, param_key, part, offset, length, crc32, width, height, last_access, updated_at)
             VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_hash, param_key) DO UPDATE SET part = 0, offset = excluded.offset,
                length = excluded.length, crc32 = excluded.crc32, width = excluded.width,
                height = excluded.height, last_access = excluded.last_access, updated_at = excluded.updated_at`,
        ).run(
            sourceHash,
            paramKey,
            entry.offset,
            entry.length,
            entry.crc32,
            width,
            height,
            now,
            now,
        )
        const info = statSync(packPath)
        db.prepare(
            `INSERT INTO packs (kind, part, fingerprint, updated_at) VALUES (?, 0, ?, ?)
             ON CONFLICT(kind, part) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
        ).run(kind, `${String(info.size)}:${String(Math.floor(info.mtimeMs))}`, now)
    }
    return { ...entry, part: 0, width, height }
}

/**
 * 判断缓存条目是否存在且 pack 切片未越界。
 *
 * @param dataDir 引擎数据目录
 * @param kind 缓存类型
 * @param sourceHash 源视频哈希
 * @param paramKey 参数键
 * @returns 存在且可读时返回条目，否则 null
 */
export function probeVideoPackEntry(
    dataDir: string,
    kind: VideoPackKind,
    sourceHash: string,
    paramKey: string,
): VideoCacheRow | null {
    const db = openVideoCache(dataDir)
    {
        const row = db
            .prepare(
                `SELECT part, offset, length, crc32, width, height FROM ${kind} WHERE source_hash = ? AND param_key = ?`,
            )
            .get(sourceHash, paramKey) as VideoCacheRow | undefined
        if (!row) {
            return null
        }
        return row
    }
}

/**
 * 读取视频抽帧/雪碧图 pack 条目字节。
 *
 * @param dataDir 引擎数据目录
 * @param kind 缓存类型
 * @param sourceHash 源视频哈希
 * @param paramKey 参数键
 * @returns 图片字节；不存在或损坏时为 null
 */
export async function readVideoPackEntry(
    dataDir: string,
    kind: VideoPackKind,
    sourceHash: string,
    paramKey: string,
): Promise<Buffer | null> {
    const row = probeVideoPackEntry(dataDir, kind, sourceHash, paramKey)
    if (!row) {
        return null
    }
    try {
        const bytes = await readThumb(videoPackPath(dataDir, kind), row)
        recordVideoAccess(dataDir, kind, sourceHash, paramKey)
        return bytes
    } catch {
        return null
    }
}

/**
 * 清理某类视频 pack 索引并重建空包（保留数据库文件）。
 *
 * @param dataDir 引擎数据目录
 * @param kind 缓存类型
 * @returns 无
 */
/** 公开接口。 @public */
export function clearVideoPack(dataDir: string, kind: VideoPackKind): void {
    const db = openVideoCache(dataDir)
    {
        db.prepare(`DELETE FROM ${kind}`).run()
        db.prepare('DELETE FROM packs WHERE kind = ?').run(kind)
        for (const [key, item] of dirtyAccesses) {
            if (item.dataDir === dataDir && item.kind === kind) {
                dirtyAccesses.delete(key)
            }
        }
        const packPath = videoPackPath(dataDir, kind)
        mkdirSync(join(dataDir, 'cache', 'video'), { recursive: true })
        writeFileSync(packPath, thumbPackMagic)
    }
}

/**
 * 登记一条转码缓存索引。
 *
 * @param dataDir 引擎数据目录
 * @param sourceSha256 源视频 SHA-256
 * @param paramFingerprint 转码参数指纹
 * @param width 输出宽度
 * @param height 输出高度
 * @param durationMs 输出时长毫秒
 * @returns 无
 */
export function registerVideoTranscode(
    dataDir: string,
    sourceSha256: string,
    paramFingerprint: string,
    width: number,
    height: number,
    durationMs: number,
): void {
    const db = openVideoCache(dataDir)
    {
        const now = nowSeconds()
        db.prepare(
            `INSERT INTO transcode (source_sha256, param_fingerprint, width, height, duration_ms, moov_front, last_access, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?)
             ON CONFLICT(source_sha256, param_fingerprint) DO UPDATE SET width = excluded.width,
                height = excluded.height, duration_ms = excluded.duration_ms, updated_at = excluded.updated_at`,
        ).run(sourceSha256, paramFingerprint, width, height, durationMs, now, now)
    }
}

/**
 * 删除转码缓存索引。
 *
 * @param dataDir 引擎数据目录
 * @param sourceSha256 源视频 SHA-256
 * @param paramFingerprint 转码参数指纹
 * @returns 无
 */
export function removeVideoTranscode(
    dataDir: string,
    sourceSha256: string,
    paramFingerprint: string,
): void {
    if (!existsSync(join(dataDir, 'video.cache.db'))) {
        return
    }
    const db = openVideoCache(dataDir)
    {
        db.prepare('DELETE FROM transcode WHERE source_sha256 = ? AND param_fingerprint = ?').run(
            sourceSha256,
            paramFingerprint,
        )
    }
}
