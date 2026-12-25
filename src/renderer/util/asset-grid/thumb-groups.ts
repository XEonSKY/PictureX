import type { AssetLayout } from '../asset-layout'
import type { ThumbLodSize } from '../thumbnail-lod'

/** 缩略图尺寸组标识：按瓦片在屏幕上的物理像素需求归档。 */
type ThumbGroupKey = 'tiny' | 'small' | 'medium' | 'large' | 'huge'

/** 一个尺寸组：给出进入可见区的基础档与停留后的升级档。 */
export interface ThumbSizeGroup {
    /** 组标识 */
    readonly key: ThumbGroupKey
    /** 组的物理像素下界（含） */
    readonly from: number
    /** 基础档位：一进入可见区就请求，按解码成本取值 */
    readonly base: ThumbLodSize
    /** 升级档位：停留后按需请求；与基础档相同表示不升级 */
    readonly idle: ThumbLodSize
}

/**
 * 尺寸组表，按物理像素需求（CSS 宽度 × 设备像素比）从小到大排列。
 *
 * 组只描述「该给多大一张图」，不关心布局与缩放：矩阵、瀑布流、列表各自把瓦片宽度
 * 换算成物理需求后落到同一个桶里，升级策略因此只有一份，不会三处各写一套。
 */
export const thumbSizeGroups: readonly ThumbSizeGroup[] = [
    { key: 'tiny', from: 0, base: 64, idle: 64 },
    { key: 'small', from: 96, base: 256, idle: 256 },
    { key: 'medium', from: 280, base: 256, idle: 1024 },
    { key: 'large', from: 600, base: 1024, idle: 2048 },
    { key: 'huge', from: 1100, base: 2048, idle: 4096 },
]

/** 严格清晰度使用的档位阶梯，从小到大。 */
const strictLadder: readonly ThumbLodSize[] = [64, 256, 1024, 2048, 4096]

/**
 * 计算「不小于显示像素」的最小档位。
 *
 * 严格清晰度下档位不允许小于实际显示像素：宁可多读一档，也不要把 256 拉到 384 的格子里
 * 放大糊掉。没有更大的档位时封顶 4096。
 *
 * @param cssWidth 瓦片显示宽度（CSS 像素）
 * @param devicePixelRatio 设备像素比
 * @returns 覆盖显示像素的最小档位
 */
export function strictTierFor(cssWidth: number, devicePixelRatio: number): ThumbLodSize {
    const css = Number.isFinite(cssWidth) ? Math.max(1, cssWidth) : 1
    const ratio = Number.isFinite(devicePixelRatio) ? Math.max(1, devicePixelRatio) : 1
    const demand = css * ratio
    for (const tier of strictLadder) {
        if (tier + 0.5 >= demand) {
            return tier
        }
    }
    return 4096
}

/** 尺寸组解析输入。 */
export interface ThumbGroupInput {
    /** 当前布局 */
    readonly layout: AssetLayout
    /** 瓦片显示宽度（CSS 像素） */
    readonly cssWidth: number
    /** 设备像素比 */
    readonly devicePixelRatio: number
    /** 强制最小档：矩阵缩放 ≤50% 时为真 */
    readonly forceTiny: boolean
}

/**
 * 按瓦片显示宽度解析尺寸组。
 *
 * @param input 布局、瓦片宽度、设备像素比与强制最小档
 * @returns 命中的尺寸组；宽度非法时回退到最小档
 */
export function resolveThumbSizeGroup(input: ThumbGroupInput): ThumbSizeGroup {
    const first = thumbSizeGroups[0] as ThumbSizeGroup
    if (input.forceTiny) {
        return first
    }
    const css = Number.isFinite(input.cssWidth) ? Math.max(1, input.cssWidth) : 1
    const ratio = Number.isFinite(input.devicePixelRatio) ? Math.max(1, input.devicePixelRatio) : 1
    const demand = css * ratio
    let matched = first
    for (const group of thumbSizeGroups) {
        if (demand + 0.5 >= group.from) {
            matched = group
        }
    }
    return matched
}
