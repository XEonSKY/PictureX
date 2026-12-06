import type { AppDatabase } from '../../database'
import { inspectLocalFile } from '../local-file'
import { albumThumbPackPath, readAlbumThumb } from './album-pack'
import type { ThumbSize } from './paths'
import { ensureThumbPackIndex } from './integrity'
import { isRecentThumbMiss, rememberThumbMiss } from './negative-cache'
import { readThumb, thumbPackMagic } from './pack'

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
    const row = database
        .prepare(
            `SELECT offset, length, crc32 FROM thumb_cache
             WHERE album_id = ? AND asset_seq = ? AND size = ? AND state = 'ready'`,
        )
        .get(albumId, assetSeq, size) as
        { offset: number; length: number; crc32: number } | undefined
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
export function resolveThumbForProtocol(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    requested: ThumbSize,
): ProtocolThumbMeta | null {
    // 键里带上缓存目录：不同库（含测试里的临时目录）互不影响。
    const missKey = `${cacheRoot}|${albumId}:${String(assetSeq)}:${String(requested)}`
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
export function readThumbAt(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): { data: Buffer; revision: string } | null {
    const health = ensureThumbPackIndex(database, cacheRoot, size)
    if (!health.usable) {
        return null
    }
    const row = readThumbRow(database, albumId, assetSeq, size)
    if (!row) {
        return null
    }
    try {
        return { data: readThumb(health.path, row), revision: health.revision }
    } catch {
        return null
    }
}

/**
 * 本地缓存完全未命中时，从相册根携带的 64 档缩略图兜底。
 *
 * 相册可能被拷到其它设备、位于只读介质或网络盘，任何读取异常都收敛为 null，
 * 由调用方返回 404。revision 使用 `album:<mtime>:<size>` 前缀，与本地产物的
 * `<size>-<mtime>` 区分，避免两类来源在渲染层缓存里互相覆盖。
 *
 * @param albumRoot 相册根目录
 * @param assetSeq 资产序号
 * @returns 缩略图、版本与回退标记；相册包中没有该条目时为 null
 */
export function readAlbumThumbFallback(
    albumRoot: string,
    assetSeq: number,
): ProtocolThumbResult | null {
    const packPath = albumThumbPackPath(albumRoot)
    // 相册包与本地 pack 同格式：先校验存在性与魔数，坏文件不进入逐条读取。
    const inspection = inspectLocalFile(packPath, {
        minBytes: thumbPackMagic.length + 1,
        magic: thumbPackMagic,
    })
    if (inspection.state !== 'ready') {
        return null
    }
    const data = readAlbumThumb(albumRoot, assetSeq)
    if (!data) {
        return null
    }
    return {
        data,
        revision: `album:${String(inspection.mtimeMs)}:${String(inspection.size)}`,
        fallback: true,
    }
}

/** 读取缩略图字节；pack 缺失或损坏时把索引打回待生成，异常一律收敛为 null。 */
export function getThumbSafely(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): Buffer | null {
    const result = readThumbAt(database, cacheRoot, albumId, assetSeq, size)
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
export function readThumbForProtocol(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    requested: ThumbSize,
): ProtocolThumbResult | null {
    const meta = resolveThumbForProtocol(database, cacheRoot, albumId, assetSeq, requested)
    if (!meta) {
        return null
    }
    const result = readThumbAt(database, cacheRoot, albumId, assetSeq, meta.size)
    if (!result) {
        return null
    }
    return { data: result.data, revision: result.revision, fallback: meta.fallback }
}
