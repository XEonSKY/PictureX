import type { AssetSummary } from '@picturex/contracts'

/** 已定位到虚拟画布上的资产瓦片。 */
export interface PositionedAsset {
    /** 资产摘要 */
    readonly item: AssetSummary
    /** 在当前列表中的下标 */
    readonly index: number
    /** 距画布左侧的像素 */
    readonly x: number
    /** 距画布顶部的像素 */
    readonly y: number
    /** 瓦片宽度（像素） */
    readonly width: number
    /** 瓦片高度（像素） */
    readonly height: number
}
