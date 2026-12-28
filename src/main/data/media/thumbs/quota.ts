import { stat, statfs } from 'node:fs/promises'
import { thumbCacheSizes } from '../../database/cache-schema'
import { openThumbsCacheDatabase } from '../../database/thumbs'
import { listThumbPackParts, thumbPackPath, type ThumbSize } from './paths'
import { recentThumbAccessKeys } from './access-lru'
import { invalidateThumbIndex } from './thumb-index'
import { invalidateThumbBytes } from './byte-lru'

/** 高水位：超过上限的 90% 触发清理。 */
const highWatermarkRatio = 0.9

/** 低水位：清理到上限的 80% 以下停止，避免刚清完又触发。 */
const lowWatermarkRatio = 0.8

/** 最小磁盘保留空间：5GB。 */
const minimumDiskReserveBytes = 5 * 1024 ** 3

/** 容量复查间隔：短时间连续生成的多张缩略图共用一次磁盘占用统计。 */
const capacityCheckIntervalMs = 30_000

/** 最近一次容量检查结果；缓存根切换或超过间隔后失效。 */
let lastCapacityCheck: {
    readonly root: string
    readonly at: number
    readonly usage: number
} | null = null

/** 估算单张缩略图写入字节，用于生成前的容量准入。 */
export function estimateThumbnailBytes(size: ThumbSize): number {
    switch (size) {
        case 64:
            return 64 * 1024
        case 256:
            return 256 * 1024
        case 1024:
            return 1024 * 1024
        case 2048:
            return 3 * 1024 * 1024
        case 4096:
            return 8 * 1024 * 1024
    }
}

/** 缩略图缓存当前物理占用（pack 文件字节数）。 */
export async function thumbnailCacheUsageBytes(cacheRoot: string): Promise<number> {
    let total = 0
    for (const size of thumbCacheSizes) {
        for (const part of listThumbPackParts(cacheRoot, size)) {
            try {
                total += (await stat(thumbPackPath(cacheRoot, size, part))).size
            } catch {
                // 并发压缩时文件可能临时消失，忽略即可。
            }
        }
    }
    return total
}

/** 按档位从大到小删除 LRU 就绪条目，为缓存腾出空间。 */
async function evictEntries(
    cacheRoot: string,
    targetFreeBytes: number,
): Promise<{ entries: number; sizes: Set<ThumbSize>; freedBytes: number }> {
    const db = openThumbsCacheDatabase(cacheRoot)
    const sizes = new Set<ThumbSize>()
    let entries = 0
    let freed = 0
    const order: readonly ThumbSize[] = [4096, 2048, 1024, 256, 64]
    const protectedKeys = recentThumbAccessKeys()
    for (const size of order) {
        if (freed >= targetFreeBytes) {
            break
        }
        const rows = db
            .prepare(
                `SELECT rowid, album_id, asset_seq, length FROM thumbs
                 WHERE size = ? AND state = 'ready' ORDER BY last_access ASC, updated_at ASC`,
            )
            .all(size) as {
            rowid: number
            album_id: number
            asset_seq: number
            length: number | null
        }[]
        if (rows.length === 0) {
            continue
        }
        const deleteStmt = db.prepare('DELETE FROM thumbs WHERE rowid = ?')
        const chosen: (typeof rows)[number][] = []
        for (const row of rows) {
            if (freed >= targetFreeBytes) {
                break
            }
            if (
                protectedKeys.has(
                    `${String(row.album_id)}:${String(row.asset_seq)}:${String(size)}`,
                )
            ) {
                continue
            }
            chosen.push(row)
            freed += Number(row.length ?? 0)
        }
        if (chosen.length > 0) {
            db.transaction(() => {
                for (const row of chosen) {
                    deleteStmt.run(row.rowid)
                }
            })
            entries += chosen.length
            sizes.add(size)
        }
    }
    if (entries > 0) {
        invalidateThumbIndex(cacheRoot)
        invalidateThumbBytes(cacheRoot)
    }
    return { entries, sizes, freedBytes: freed }
}

/**
 * 生成缩略图前的容量准入：先触发配额清理，再检查缓存上限与磁盘保留空间。
 *
 * @param cacheRoot 缓存根目录
 * @param limitBytes 缓存上限字节
 * @param estimatedBytes 本次预计写入字节
 * @returns 允许写入时返回 true
 */
export async function ensureThumbnailCapacity(
    cacheRoot: string,
    limitBytes: number,
    estimatedBytes: number,
): Promise<boolean> {
    try {
        const now = Date.now()
        const previous = lastCapacityCheck
        if (
            previous !== null &&
            previous.root === cacheRoot &&
            now - previous.at < capacityCheckIntervalMs &&
            previous.usage + estimatedBytes <= limitBytes
        ) {
            return true
        }
        let usage = await thumbnailCacheUsageBytes(cacheRoot)
        // 超过高水位时按 LRU 逐行单事务删除索引；死字节留给后台 GC 重写 pack，
        // 不在缩略图生成热路径同步压缩整包。
        if (usage > limitBytes * highWatermarkRatio) {
            const targetUsage = limitBytes * lowWatermarkRatio
            const { freedBytes } = await evictEntries(cacheRoot, Math.max(0, usage - targetUsage))
            usage = Math.max(0, usage - freedBytes)
        }
        lastCapacityCheck = { root: cacheRoot, at: Date.now(), usage }
        if (usage + estimatedBytes > limitBytes) {
            return false
        }
        const fsStats = await statfs(cacheRoot)
        const freeBytes = Number(fsStats.bavail) * Number(fsStats.bsize)
        const totalBytes = Number(fsStats.blocks) * Number(fsStats.bsize)
        const reserve = Math.max(minimumDiskReserveBytes, Math.floor(totalBytes * 0.02))
        // 写入新条目 + 后续压缩临时文件的峰值余量。
        return freeBytes - estimatedBytes * 2 >= reserve
    } catch {
        // statfs 不可用时不阻断缩略图；配额仍尽力清理。
        return true
    }
}
