import type { PixivCacheStats } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import {
    createPixivImageCache,
    PIXIV_IMAGE_PARTITIONS,
    type PixivImageCache,
    type PixivImagePartition,
} from './image-cache'

/**
 * 创建指向缓存落点的 Pixiv 缓存管理器。
 *
 * @param dataDir 数据目录
 * @returns 缓存管理器
 */
function pixivCacheOf(dataDir: string): PixivImageCache {
    return createPixivImageCache({ dataDir })
}

/** Pixiv 缓存分区尺寸。 */
export interface PixivCacheSizes {
    /** 分区到字节数，键恒为全部分区 */
    bytes: Record<PixivImagePartition, number>
    /** 分区到文件数，键恒为全部分区 */
    files: Record<PixivImagePartition, number>
}

/** 缓存统计默认有效期：15 秒。 */
export const PIXIV_CACHE_STATS_TTL_MS = 15_000

/** 缓存统计读取器选项。 */
export interface PixivCacheStatsReaderOptions {
    /** 实际测量函数；调用方负责扫描缓存目录 */
    measure: () => Promise<PixivCacheSizes>
    /** 有效期（毫秒），省略时使用默认 15 秒 */
    ttlMs?: number
    /** 当前时间（毫秒），测试可注入 */
    now?: () => number
}

/** 带短 TTL 的缓存统计读取器。 */
export interface PixivCacheStatsReader {
    /**
     * 读取统计：TTL 内复用上次结果，过期后重新测量。
     *
     * @returns 分区字节、文件数、合计与测量时间
     */
    read: () => Promise<PixivCacheStats>
    /**
     * 主动失效：清理缓存后调用，下一次读取重新测量。
     *
     * @returns 无
     */
    invalidate: () => void
}

/**
 * 读取 Pixiv 缓存分区统计。
 *
 * @param dataDir 数据目录
 * @returns 分区到字节数与文件数，键恒为全部分区
 */
export async function readPixivCacheSizes(dataDir: string): Promise<PixivCacheSizes> {
    const bytes = {} as Record<PixivImagePartition, number>
    const files = {} as Record<PixivImagePartition, number>
    for (const partition of PIXIV_IMAGE_PARTITIONS) {
        bytes[partition] = 0
        files[partition] = 0
    }
    for (const item of await pixivCacheOf(dataDir).stats()) {
        bytes[item.partition] = item.bytes
        files[item.partition] = item.entries
    }
    return { bytes, files }
}

/**
 * 创建带短 TTL 的缓存统计读取器。
 *
 * 统计需要扫描整个缓存目录，首页每次进入都全量读取代价太高；短 TTL 内复用上次结果，
 * 清理缓存后由调用方主动失效。测量与读取都是同步函数，引擎单线程下不会出现两次
 * 测量交错写入缓存的情况，因此无需额外加锁。
 *
 * @param options 测量函数、TTL 与时钟
 * @returns 读取与失效方法
 */
export function createPixivCacheStatsReader(
    options: PixivCacheStatsReaderOptions,
): PixivCacheStatsReader {
    const ttlMs = options.ttlMs ?? PIXIV_CACHE_STATS_TTL_MS
    const now = options.now ?? Date.now
    let cached: PixivCacheStats | null = null
    let cachedAt = 0
    let inflight: Promise<PixivCacheStats> | null = null
    return {
        read: async () => {
            const at = now()
            if (cached !== null && at - cachedAt < ttlMs) {
                return cached
            }
            if (inflight) {
                return inflight
            }
            inflight = (async () => {
                const { bytes, files } = await options.measure()
                const totalBytes = Object.values(bytes).reduce((sum, value) => sum + value, 0)
                cached = { bytes, files, totalBytes, measuredAt: at }
                cachedAt = at
                return cached
            })()
            try {
                return await inflight
            } finally {
                inflight = null
            }
        },
        invalidate: () => {
            cached = null
            cachedAt = 0
        },
    }
}

/**
 * 清空 Pixiv 缓存分区并同步清理索引行。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录
 * @param partitions 要清理的分区，缺省为全部四个
 * @returns 删除的字节数与文件数
 */
export async function clearPixivCache(
    database: AppDatabase,
    dataDir: string,
    partitions: readonly PixivImagePartition[] = PIXIV_IMAGE_PARTITIONS,
): Promise<{ removedBytes: number; removedEntries: number }> {
    const cache = pixivCacheOf(dataDir)
    let removedBytes = 0
    let removedEntries = 0
    for (const item of await cache.stats()) {
        if (!partitions.includes(item.partition)) {
            continue
        }
        removedBytes += item.bytes
        removedEntries += item.entries
    }
    await cache.clear(partitions)
    try {
        const placeholders = partitions.map(() => '?').join(', ')
        database
            .prepare(`DELETE FROM pixiv_image_cache WHERE partition IN (${placeholders})`)
            .run(...partitions)
    } catch {
        // 表不存在时忽略：文件已删除，索引本就可重建
    }
    return { removedBytes, removedEntries }
}
