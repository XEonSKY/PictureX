import type { AssetSummary } from '../../contracts'
import { thumbLargeSize, thumbMediumSize } from '../../contracts/thumbnail-sizes'
import { pickThumbUrl } from '../thumbnail-lod'

/** 本地图片在查看器里的三级来源。 */
export interface LocalImageStages {
    /** 中图：立即显示的占位。 */
    readonly medium: string | null
    /** 大图：原图前的高清过渡；与中图相同时为 null。 */
    readonly large: string | null
    /** 原图或转码预览；图片的最终来源。 */
    readonly original: string | null
}

/**
 * 解析本地图片的中图、大图与原图地址。
 *
 * @param asset 资产摘要
 * @returns 三级图片来源
 */
export function resolveLocalImageStages(asset: AssetSummary): LocalImageStages {
    const medium = pickThumbUrl(asset, thumbMediumSize) ?? asset.thumbUrl ?? null
    const largeCandidate = pickThumbUrl(asset, thumbLargeSize)
    const original = asset.previewUrl ?? asset.originalUrl ?? null
    return {
        medium,
        large:
            largeCandidate !== null && largeCandidate !== medium && largeCandidate !== original
                ? largeCandidate
                : null,
        original,
    }
}
