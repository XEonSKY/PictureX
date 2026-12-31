/**
 * 本地缩略图尺寸档位，与 Pixiv 的中图/大图口径保持一致。
 *
 * 540 档作为列表中图，1200 档作为网格与查看器大图；
 * 超过 1200 档需求时不再生成缩略图，直接使用原图。
 */
export const thumbMediumSize = 540

/** 本地大图档位，对应 Pixiv 的 1200px 大图。 */
export const thumbLargeSize = 1200

/** 全部缩略图档位，由小到大。 */
export const thumbnailTiers = [thumbMediumSize, thumbLargeSize] as const

/** 本地缩略图档位类型。 */
export type ThumbnailTier = (typeof thumbnailTiers)[number]
