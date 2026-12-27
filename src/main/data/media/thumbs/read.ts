import { openThumbsCacheDatabase } from '../../database/thumbs'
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
    /** WebP 字节 */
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
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 索引行；未就绪时为 null
 */
function readThumbRow(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): { offset: number; length: number; crc32: number } | null {
    const row = openThumbsCacheDatabase(cacheRoot)
        .prepare(
            `SELECT offset, length, crc32 FROM thumbs
             WHERE album_id = ? AND asset_seq = ? AND size = ? AND state = 'ready'`,
        )
        .get(albumId, assetSeq, size) as
        { offset: number; length: number; crc32: number } | undefined
    return row ?? null
}

/**
 * 移除无法读取的缩略图索引行，让后续请求或分析重新生成。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 档位
 * @returns 无
 */
function dropThumbRow(cacheRoot: string, albumId: number, assetSeq: number, size: ThumbSize): void {
    try {
        openThumbsCacheDatabase(cacheRoot)
            .prepare('DELETE FROM thumbs WHERE album_id = ? AND asset_seq = ? AND size = ?')
            .run(albumId, assetSeq, size)
    } catch {
        // 索引删除失败时保留负缓存；下一次请求仍会再次尝试自愈。
    }
}

/** 条目级稳定缓存版本：内容 crc 与长度不变时，即使 pack 被压缩重写版本也不变。 */
function entryRevision(row: { crc32: number; length: number }): string {
    return `${Number(row.crc32).toString(16)}-${String(row.length)}`
}

/** 读取命中时节流更新 last_access：同一热条目每小时最多写一次。 */
const thumbAccessTouchIntervalMs = 60 * 60 * 1000
/** 进程内访问节流表：避免每次命中都执行一条无效果的 UPDATE。 */
const thumbAccessTouchedAt = new Map<string, number>()
const thumbAccessTouchedLimit = 4_096

/**
 * 记录一次缩略图访问，供 LRU 清理排序使用。
 *
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 档位
 * @returns 无
 */
function touchThumbAccess(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): void {
    const now = Date.now()
    const key = `${cacheRoot}|${String(albumId)}|${String(assetSeq)}|${String(size)}`
    const last = thumbAccessTouchedAt.get(key)
    if (last !== undefined && now - last < thumbAccessTouchIntervalMs) {
        return
    }
    thumbAccessTouchedAt.delete(key)
    thumbAccessTouchedAt.set(key, now)
    while (thumbAccessTouchedAt.size > thumbAccessTouchedLimit) {
        const oldest = thumbAccessTouchedAt.keys().next().value
        if (oldest === undefined) {
            break
        }
        thumbAccessTouchedAt.delete(oldest)
    }
    try {
        openThumbsCacheDatabase(cacheRoot)
            .prepare(
                `UPDATE thumbs SET last_access = ?
                 WHERE album_id = ? AND asset_seq = ? AND size = ? AND state = 'ready' AND last_access < ?`,
            )
            .run(now, albumId, assetSeq, size, now - thumbAccessTouchIntervalMs)
    } catch {
        // 访问统计失败不影响缩略图读取。
    }
}

/**
 * 解析协议可用的缩略图档位与 pack 版本，不读取图片字节。
 *
 * pack 文件缺失时跳过该档位；全部档位缺失返回 null。
 *
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param requested 请求档位
 * @returns 命中档位与版本；全部缺失时为 null
 */
export async function resolveThumbForProtocol(
    cacheRoot: string,
    albumId: number,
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
        const health = await ensureThumbPackIndex(cacheRoot, size)
        if (!health.usable) {
            continue
        }
        const row = readThumbRow(cacheRoot, albumId, assetSeq, size)
        if (!row) {
            continue
        }
        return { size, revision: entryRevision(row), fallback: index > 0 }
    }
    rememberThumbMiss(missKey, now)
    return null
}

/**
 * 读取指定档位的缩略图字节。
 *
 * pack 缺失、索引越界或 CRC 校验失败时返回 null，不向调用方抛错。
 *
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 缩略图与版本；不可读时为 null
 */
export async function readThumbAt(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): Promise<{ data: Buffer; revision: string } | null> {
    const health = await ensureThumbPackIndex(cacheRoot, size)
    if (!health.usable) {
        return null
    }
    const row = readThumbRow(cacheRoot, albumId, assetSeq, size)
    if (!row) {
        return null
    }
    try {
        const data = await readThumb(health.path, row)
        touchThumbAccess(cacheRoot, albumId, assetSeq, size)
        return { data, revision: entryRevision(row) }
    } catch {
        dropThumbRow(cacheRoot, albumId, assetSeq, size)
        return null
    }
}

/**
 * 读取比目标档位更大的最近可用缩略图字节，供降采样复用，避免重新解码原图。
 *
 * 候选包含 256 档：64 档缺失时可从已缓存的 256 档缩小恢复，不再回退原图。
 *
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 目标档位
 * @returns 可用的大档缩略图字节；没有时为 null
 */
export async function readLargerThumbForScale(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): Promise<Buffer | null> {
    for (const tier of [256, 1024, 2048, 4096] as const) {
        if (tier <= size) {
            continue
        }
        const hit = await readThumbAt(cacheRoot, albumId, assetSeq, tier)
        if (hit && hit.data.length > 0) {
            return hit.data
        }
    }
    return null
}

/** 读取缩略图字节；pack 缺失或损坏时把索引打回待生成，异常一律收敛为 null。 */
/**
 * 公开接口。
 * @public
 */
export async function getThumbSafely(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): Promise<Buffer | null> {
    const result = await readThumbAt(cacheRoot, albumId, assetSeq, size)
    return result ? result.data : null
}

/**
 * 读取协议所需的缩略图，缺失档位按距离就近回退。
 *
 * 所有档位都不可读时返回 null：调用方返回 404，交给渲染层占位，绝不回退原图。
 *
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param requested 请求档位
 * @returns 缩略图结果；全部档位缺失时为 null
 */
export async function readThumbForProtocol(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    requested: ThumbSize,
): Promise<ProtocolThumbResult | null> {
    // 单个协议请求只解析一次候选档位并直接读字节；先 resolve 再 readThumbAt 会把
    // pack 健康检查与索引行查询各做两遍，首屏上百张缩略图就是上百次多余查询。
    const missKey = thumbMissKey(cacheRoot, albumId, assetSeq, requested)
    const now = Date.now()
    if (isRecentThumbMiss(missKey, now)) {
        return null
    }
    const candidates: readonly ThumbSize[] = [requested, ...thumbFallbackOrder(requested)]
    for (const [index, size] of candidates.entries()) {
        // 先查索引行：绝大多数回退档位根本没有条目，不必为它们做 pack stat/健康校验。
        const row = readThumbRow(cacheRoot, albumId, assetSeq, size)
        if (!row) {
            continue
        }
        const health = await ensureThumbPackIndex(cacheRoot, size)
        if (!health.usable) {
            continue
        }
        try {
            const data = await readThumb(health.path, row)
            // 协议命中同样要刷新 LRU，否则清理会按“创建先后”淘汰最常看的 64/256 档。
            touchThumbAccess(cacheRoot, albumId, assetSeq, size)
            return { data, revision: entryRevision(row), fallback: index > 0 }
        } catch {
            dropThumbRow(cacheRoot, albumId, assetSeq, size)
            continue
        }
    }
    rememberThumbMiss(missKey, now)
    return null
}
