/**
 * 缩略图访问 LRU：读取路径只记录内存，周期/退出前按批单事务落库。
 *
 * 这样热读零写入；GC/配额通过最近访问集合保护刚看过的条目，避免未刷盘即被淘汰。
 */
import { openThumbsCacheDatabase } from '../../database/thumbs'
import type { ThumbSize } from './paths'

interface AccessEntry {
    readonly cacheRoot: string
    readonly albumId: number
    readonly assetSeq: number
    readonly size: ThumbSize
    readonly touchedAt: number
    persistedAt: number
}

const maxEntries = 20_000
const flushIntervalMs = 30_000
const recentProtectionMs = 10 * 60_000
const accesses = new Map<string, AccessEntry>()
let flushTimer: ReturnType<typeof setInterval> | null = null
let flushing = false

function accessKey(albumId: number, assetSeq: number, size: ThumbSize): string {
    return `${String(albumId)}:${String(assetSeq)}:${String(size)}`
}

/**
 * 记录一次缩略图访问（仅内存，不写库）。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 档位
 * @param now 当前时间
 * @returns 无
 */
export function recordThumbAccess(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
    now = Date.now(),
): void {
    const key = `${cacheRoot}|${accessKey(albumId, assetSeq, size)}`
    const existing = accesses.get(key)
    if (existing) {
        accesses.delete(key)
        accesses.set(key, { ...existing, touchedAt: now })
        return
    }
    accesses.set(key, {
        cacheRoot,
        albumId,
        assetSeq,
        size,
        touchedAt: now,
        persistedAt: 0,
    })
    while (accesses.size > maxEntries) {
        const oldest = accesses.keys().next().value
        if (oldest === undefined) {
            break
        }
        accesses.delete(oldest)
    }
}

/**
 * 生成最近访问集合（键 `albumId:seq:size`），供批量淘汰一次判定。
 *
 * @param now 当前时间
 * @returns 最近访问受保护键集合
 */
export function recentThumbAccessKeys(now = Date.now()): Set<string> {
    const keys = new Set<string>()
    for (const entry of accesses.values()) {
        if (now - entry.touchedAt <= recentProtectionMs) {
            keys.add(accessKey(entry.albumId, entry.assetSeq, entry.size))
        }
    }
    return keys
}

/**
 * 把最久未刷的访问记录按对每个缓存根单事务批量落库。
 *
 * @param limit 单次最多刷新的条数
 * @param now 当前时间
 * @returns 实际刷新的条数
 */
export function flushThumbAccesses(limit = 1000, now = Date.now()): number {
    if (flushing || accesses.size === 0) {
        return 0
    }
    flushing = true
    let flushed = 0
    try {
        const pending = [...accesses.entries()]
            .filter(
                ([, entry]) =>
                    entry.persistedAt === 0 || now - entry.persistedAt >= flushIntervalMs,
            )
            .sort((left, right) => left[1].touchedAt - right[1].touchedAt)
            .slice(0, limit)
        const byRoot = new Map<string, typeof pending>()
        for (const item of pending) {
            const list = byRoot.get(item[1].cacheRoot) ?? []
            list.push(item)
            byRoot.set(item[1].cacheRoot, list)
        }
        for (const [cacheRoot, items] of byRoot) {
            try {
                const db = openThumbsCacheDatabase(cacheRoot)
                const statement = db.prepare(
                    `UPDATE thumbs SET last_access = ?
                     WHERE album_id = ? AND asset_seq = ? AND size = ? AND state = 'ready'`,
                )
                db.transaction(() => {
                    for (const [key, entry] of items) {
                        // 与历史口径一致存毫秒时间戳，GC/配额按 last_access 排序可直接比较。
                        statement.run(entry.touchedAt, entry.albumId, entry.assetSeq, entry.size)
                        entry.persistedAt = now
                        accesses.set(key, entry)
                        flushed += 1
                    }
                })
            } catch {
                // 缓存库不可写时不阻塞退出；下次启动会重新建立访问统计。
            }
        }
    } finally {
        flushing = false
    }
    return flushed
}

/**
 * 启动周期批量刷盘；定时器不阻止进程退出。
 *
 * @returns 无
 */
export function startThumbAccessFlush(): void {
    if (flushTimer !== null) {
        return
    }
    flushTimer = setInterval(() => {
        flushThumbAccesses()
    }, flushIntervalMs)
    flushTimer.unref?.()
}

/**
 * 停止周期刷盘并把剩余访问记录尽力落库。
 *
 * @returns 无
 */
export function stopThumbAccessFlush(): void {
    if (flushTimer !== null) {
        clearInterval(flushTimer)
        flushTimer = null
    }
    flushThumbAccesses(accesses.size)
}

/**
 * 清空访问记录（测试/清缓存）。
 *
 * @returns 无
 */
export function resetThumbAccesses(): void {
    accesses.clear()
}
