import { openThumbsCacheDatabase } from '../../database/thumbs'
import { recordThumbAccess } from './access-lru'
import { invalidateThumbBytes } from './byte-lru'
import { isRecentThumbMiss, rememberThumbMiss, thumbMissKey } from './negative-cache'
import { readThumb } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'
import {
    getThumbIndexEntry,
    invalidateThumbIndexForAsset,
    thumbIndexRevision,
    type ThumbIndexEntry,
} from './thumb-index'
import { thumbnailTiers } from '../../../../renderer/contracts/thumbnail-sizes'

/** 缩略图档位阶梯，与生成顺序一致。 */
const thumbTiers: readonly ThumbSize[] = thumbnailTiers

/** 协议读取缩略图的元信息。 */
export interface ProtocolThumbMeta {
    /** 实际命中的档位 */
    readonly size: ThumbSize
    /** 内容版本：crc32 与长度不变时 pack 重写/压缩也不换 URL */
    readonly revision: string
    /** 是否由其他档位就近回退 */
    readonly fallback: boolean
}

/** 协议读取缩略图的结果。 */
export interface ProtocolThumbResult {
    /** WebP 字节 */
    readonly data: Buffer
    /** 内容版本 */
    readonly revision: string
    /** 是否由其他档位就近回退 */
    readonly fallback: boolean
}

/** 条件读取结果：命中 ETag 时不读取字节。 */
export type ConditionalThumbResult =
    | { readonly status: 'not-modified'; readonly meta: ProtocolThumbMeta }
    | {
          readonly status: 'ok'
          readonly data: Buffer
          readonly revision: string
          readonly fallback: boolean
      }

/**
 * 按「先大后小」排列回退档位。
 *
 * @param requested 请求档位
 * @param available 可选档位
 * @returns 回退顺序
 */
export function thumbFallbackOrder(
    requested: ThumbSize,
    available: readonly ThumbSize[] = thumbTiers,
): ThumbSize[] {
    const larger = available.filter((tier) => tier > requested).sort((left, right) => left - right)
    const smaller = available.filter((tier) => tier < requested).sort((left, right) => right - left)
    return [...larger, ...smaller]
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
    invalidateThumbIndexForAsset(cacheRoot, albumId, assetSeq)
    invalidateThumbBytes(cacheRoot, albumId, assetSeq, size)
}

/**
 * 遍历回退候选并直接读取；index 来自内存索引，命中时不执行 SQL/stat/CRC。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param requested 请求档位
 * @param ifNoneMatch 条件请求 ETag
 * @returns 条件结果；不可读时为 null
 */
async function readThumbCandidates(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    requested: ThumbSize,
    ifNoneMatch?: string | null,
    rememberMiss = true,
): Promise<ConditionalThumbResult | null> {
    const missKey = thumbMissKey(cacheRoot, albumId, assetSeq, requested)
    const now = Date.now()
    if (isRecentThumbMiss(missKey, now)) {
        return null
    }
    const candidates: readonly ThumbSize[] = [requested, ...thumbFallbackOrder(requested)]
    for (const [index, size] of candidates.entries()) {
        const entry = getThumbIndexEntry(cacheRoot, albumId, assetSeq, size)
        if (!entry) {
            continue
        }
        const revision = thumbIndexRevision(entry)
        const fallback = index > 0
        if (ifNoneMatch === `"${revision}"`) {
            // 304 不读取任何字节、不触碰 fd、不写访问记录。
            return { status: 'not-modified', meta: { size, revision, fallback } }
        }
        try {
            const data = await readThumb(thumbPackPath(cacheRoot, size, entry.part), entry)
            recordThumbAccess(cacheRoot, albumId, assetSeq, size)
            return { status: 'ok', data, revision, fallback }
        } catch {
            dropThumbRow(cacheRoot, albumId, assetSeq, size)
            continue
        }
    }
    if (rememberMiss) {
        rememberThumbMiss(missKey, now)
    }
    return null
}

/**
 * 解析协议可用的缩略图档位与内容版本，不读取图片字节。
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
    const missKey = thumbMissKey(cacheRoot, albumId, assetSeq, requested)
    const now = Date.now()
    if (isRecentThumbMiss(missKey, now)) {
        return null
    }
    const candidates: readonly ThumbSize[] = [requested, ...thumbFallbackOrder(requested)]
    for (const [index, size] of candidates.entries()) {
        const entry = getThumbIndexEntry(cacheRoot, albumId, assetSeq, size)
        if (!entry) {
            continue
        }
        return { size, revision: thumbIndexRevision(entry), fallback: index > 0 }
    }
    rememberThumbMiss(missKey, now)
    return null
}

/**
 * 读取指定档位的缩略图字节。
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
    const entry: ThumbIndexEntry | null = getThumbIndexEntry(cacheRoot, albumId, assetSeq, size)
    if (!entry) {
        return null
    }
    try {
        const data = await readThumb(thumbPackPath(cacheRoot, size, entry.part), entry)
        recordThumbAccess(cacheRoot, albumId, assetSeq, size)
        return { data, revision: thumbIndexRevision(entry) }
    } catch {
        dropThumbRow(cacheRoot, albumId, assetSeq, size)
        return null
    }
}

/**
 * 读取比目标档位更大的最近可用缩略图字节，供降采样复用，避免重新解码原图。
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
    for (const tier of thumbnailTiers) {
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

/**
 * 读取协议所需的缩略图，缺失档位按距离就近回退。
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
    const result = await readThumbCandidates(cacheRoot, albumId, assetSeq, requested)
    if (!result || result.status === 'not-modified') {
        return null
    }
    return { data: result.data, revision: result.revision, fallback: result.fallback }
}

/**
 * 协议层条件读取：先做内存索引与 ETag 比较，命中 304 时零文件读取。
 *
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param requested 请求档位
 * @param ifNoneMatch 请求的 If-None-Match
 * @returns 304/200 结果；不可读时为 null
 */
export async function readThumbForProtocolConditional(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    requested: ThumbSize,
    ifNoneMatch: string | null,
    rememberMiss = true,
): Promise<ConditionalThumbResult | null> {
    return readThumbCandidates(cacheRoot, albumId, assetSeq, requested, ifNoneMatch, rememberMiss)
}
