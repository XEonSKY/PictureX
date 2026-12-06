import type { AppDatabase } from '@picturex/core/db'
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

/**
 * 读取 Pixiv 缓存分区统计。
 *
 * @param dataDir 数据目录
 * @returns 分区到字节数与文件数，键恒为全部分区
 */
export function readPixivCacheSizes(dataDir: string): {
    bytes: Record<PixivImagePartition, number>
    files: Record<PixivImagePartition, number>
} {
    const bytes = {} as Record<PixivImagePartition, number>
    const files = {} as Record<PixivImagePartition, number>
    for (const partition of PIXIV_IMAGE_PARTITIONS) {
        bytes[partition] = 0
        files[partition] = 0
    }
    for (const item of pixivCacheOf(dataDir).stats()) {
        bytes[item.partition] = item.bytes
        files[item.partition] = item.entries
    }
    return { bytes, files }
}

/**
 * 清空 Pixiv 缓存分区并同步清理索引行。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录
 * @param partitions 要清理的分区，缺省为全部四个
 * @returns 删除的字节数与文件数
 */
export function clearPixivCache(
    database: AppDatabase,
    dataDir: string,
    partitions: readonly PixivImagePartition[] = PIXIV_IMAGE_PARTITIONS,
): { removedBytes: number; removedEntries: number } {
    const cache = pixivCacheOf(dataDir)
    let removedBytes = 0
    let removedEntries = 0
    for (const item of cache.stats()) {
        if (!partitions.includes(item.partition)) {
            continue
        }
        removedBytes += item.bytes
        removedEntries += item.entries
    }
    cache.clear(partitions)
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
