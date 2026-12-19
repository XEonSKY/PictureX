import type { AppDatabase } from '../../database'
import { thumbsPrepare } from '../../database/thumbs'
import type { ThumbSize } from './paths'
import { ensureThumbPackIndex } from './integrity'
import { isRecentThumbMiss, rememberThumbMiss, thumbMissKey } from './negative-cache'
import { readThumb } from './pack'

/** 缩略图档位阶梯，与生成顺序一致。 */
const thumbTiers: readonly ThumbSize[] = [64, 256, 1024, 2048, 4096]

/** 协议读取缩略图的元信息。 */
export interface ProtocolThumbMeta {
    /** 实际命中的档位 */
    readonly size: ThumbSize
    /** pack 物理版本，供读取方缓存失效 */
    readonly revision: string
    /** 是否由其他档位就近回退 */
    readonly fallback: boolean
}

/** 协议读取缩略图的结果。 */
export interface ProtocolThumbResult {
    /** JPEG 字节 */
    readonly data: Buffer
    /** pack 物理版本，供读取方缓存失效 */
    readonly revision: string
    /** 是否由其他档位就近回退 */
    readonly fallback: boolean
}

/**
 * 按「先大后小」排列回退档位。
 *
 * 有更大的档位时优先用它缩图：缩图清晰，放大发糊。只有全部更大档都缺失时
 * 才退回更小的档位，避免请求 256 时明明存在 1024 却拿 64 顶上。
 *
 * @param requested 请求档位
 * @param available 可选档位
 * @returns 回退顺序
 */
function thumbFallbackOrder(
    requested: ThumbSize,
    available: readonly ThumbSize[] = thumbTiers,
): ThumbSize[] {
    const larger = available.filter((tier) => tier > requested).sort((left, right) => left - right)
    const smaller = available.filter((tier) => tier < requested).sort((left, right) => right - left)
    return [...larger, ...smaller]
}

/**
 * 读取单个档位的索引行。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 索引行；未就绪时为 null
 */
function readThumbRow(
    database: AppDatabase,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): { offset: number; length: number; crc32: number } | null {
    const row = thumbsPrepare(
        database,
        `SELECT offset, length, crc32 FROM thumb_index
         WHERE album_id = ? AND asset_seq = ? AND size = ? AND state = 'ready'`,
    ).get(albumId, assetSeq, size) as { offset: number; length: number; crc32: number } | undefined
    return row ?? null
}

/**
 * 解析协议可用的缩略图档位与 pack 版本，不读取图片字节。
 *
 * pack 文件缺失时跳过该档位；全部档位缺失返回 null。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param requested 请求档位
 * @returns 命中档位与版本；全部缺失时为 null
 */
export async function resolveThumbForProtocol(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    requested: ThumbSize,
): Promise<ProtocolThumbMeta | null> {
    // 键里带上缓存目录：不同库（含测试里的临时目录）互不影响。
    const missKey = thumbMissKey(cacheRoot, albumId, assetSeq, requested)
    const now = Date.now()
    if (isRecentThumbMiss(missKey, now)) {
        return null
    }
    const candidates: readonly ThumbSize[] = [requested, ...thumbFallbackOrder(requested)]
    for (const [index, size] of candidates.entries()) {
        // pack 缺失/损坏时 ensureThumbPackIndex 会把失效索引打回 pending，下一次预热即可重建。
        const health = ensureThumbPackIndex(database, cacheRoot, size)
        if (!health.usable) {
            continue
        }
        if (!readThumbRow(database, albumId, assetSeq, size)) {
            continue
        }
        return { size, revision: health.revision, fallback: index > 0 }
    }
    rememberThumbMiss(missKey, now)
    return null
}

/**
 * 读取指定档位的缩略图字节。
 *
 * pack 缺失、索引越界或 CRC 校验失败时返回 null，不向调用方抛错。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 缩略图与版本；不可读时为 null
 */
export async function readThumbAt(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): Promise<{ data: Buffer; revision: string } | null> {
    const health = ensureThumbPackIndex(database, cacheRoot, size)
    if (!health.usable) {
        return null
    }
    const row = readThumbRow(database, albumId, assetSeq, size)
    if (!row) {
        return null
    }
    try {
        return { data: await readThumb(health.path, row), revision: health.revision }
    } catch {
        return null
    }
}

/** 读取缩略图字节；pack 缺失或损坏时把索引打回待生成，异常一律收敛为 null。 */
export async function getThumbSafely(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): Promise<Buffer | null> {
    const result = await readThumbAt(database, cacheRoot, albumId, assetSeq, size)
    return result ? result.data : null
}

/**
 * 读取协议所需的缩略图，缺失档位按距离就近回退。
 *
 * 所有档位都不可读时返回 null：调用方返回 404，交给渲染层占位，绝不回退原图。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param requested 请求档位
 * @returns 缩略图结果；全部档位缺失时为 null
 */
export async function readThumbForProtocol(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    requested: ThumbSize,
): Promise<ProtocolThumbResult | null> {
    const meta = await resolveThumbForProtocol(database, cacheRoot, albumId, assetSeq, requested)
    if (!meta) {
        return null
    }
    const result = await readThumbAt(database, cacheRoot, albumId, assetSeq, meta.size)
    if (!result) {
        return null
    }
    return { data: result.data, revision: result.revision, fallback: meta.fallback }
}
