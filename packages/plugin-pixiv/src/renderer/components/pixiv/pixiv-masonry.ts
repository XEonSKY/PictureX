import type { PixivCardItem } from './pixiv-card'
import {
    matrixRadius,
    resolveMatrixMetrics,
} from '@picturex/renderer/lib/asset-grid/matrix-geometry'

/**
 * Pixiv 列表几何参数。
 *
 * 瀑布流与作品卡矩阵共用同一组可注入参数：默认值与页面节奏一致，
 * 调用方（以及测试）可以整体替换，不再把数值散落在组件与样式里。
 */
export interface PixivListMetricsOptions {
    /** 瀑布流最小列宽；列数按容器宽度整除 */
    readonly minColumnWidth?: number
    /** 列间距 */
    readonly gap?: number
    /** 卡片圆角 */
    readonly radius?: number
    /** 最大列数：再宽只是把卡片撑大，不无限加列 */
    readonly maxColumns?: number
}

/** 列表几何的默认参数：最小列宽 168、间距 12、圆角 16、最多 8 列。 */
const pixivListMetricsDefaults: Readonly<Required<PixivListMetricsOptions>> = Object.freeze({
    minColumnWidth: 168,
    gap: 12,
    radius: 16,
    maxColumns: 8,
})

/** 内容卡片（作品卡）的圆角：设计规范「内容卡 16、图片瓦片 12」。 */
const pixivCardRadius = 16

/**
 * 内容卡片所在矩阵档位。
 *
 * 资产矩阵以 128px 为 100% 基准；作品卡需要在卡内放两行标题，
 * 因此取 120% 档（目标边长约 154px），列数与间距仍由矩阵几何统一换算。
 */
const contentCardZoom = 1.2

/** 封面比例的夹紧区间：极端长图会把一列拉成细线。 */
const minAspect = 0.5
const maxAspect = 2.2

/** 宽高比未知时的回退值：与方形缩略图的 3:4 观感一致。 */
const fallbackAspect = 0.75

/** 瀑布流几何参数。 */
export interface PixivMasonryMetrics {
    /** 列数 */
    readonly columns: number
    /** 列间距 */
    readonly gap: number
    /** 列宽 */
    readonly columnWidth: number
    /** 卡片圆角 */
    readonly radius: number
}

/** 作品卡矩阵几何参数。 */
export interface PixivGridMetrics {
    /** 列数 */
    readonly columns: number
    /** 卡片间距 */
    readonly gap: number
    /** 卡片宽度（按整行铺满换算） */
    readonly tile: number
    /** 内容卡片圆角 */
    readonly radius: number
    /** 密档（瓦片不承载文字）圆角：与资产矩阵同一套档位 */
    readonly denseRadius: number
}

/** 一张瓦片的落位。 */
interface PixivMasonryTile {
    /** 卡片数据 */
    readonly item: PixivCardItem
    /** 在输入列表中的下标 */
    readonly index: number
    /** 左上角横坐标 */
    readonly x: number
    /** 左上角纵坐标 */
    readonly y: number
    /** 瓦片宽度 */
    readonly width: number
    /** 瓦片高度 */
    readonly height: number
}

/** 瀑布流布局结果。 */
export interface PixivMasonryLayout {
    /** 全部瓦片 */
    readonly tiles: PixivMasonryTile[]
    /** 画布高度 */
    readonly height: number
}

/**
 * 把可选的几何参数补齐为完整参数。
 *
 * @param options 调用方覆盖的参数
 * @returns 完整参数；非法数值回落到默认值
 */
function resolveMetricsOptions(
    options: PixivListMetricsOptions,
): Required<PixivListMetricsOptions> {
    const minColumnWidth = options.minColumnWidth ?? pixivListMetricsDefaults.minColumnWidth
    const gap = options.gap ?? pixivListMetricsDefaults.gap
    const radius = options.radius ?? pixivListMetricsDefaults.radius
    const maxColumns = options.maxColumns ?? pixivListMetricsDefaults.maxColumns
    return {
        minColumnWidth:
            minColumnWidth > 0 ? minColumnWidth : pixivListMetricsDefaults.minColumnWidth,
        gap: gap >= 0 ? gap : pixivListMetricsDefaults.gap,
        radius: radius >= 0 ? radius : pixivListMetricsDefaults.radius,
        maxColumns: maxColumns > 0 ? Math.floor(maxColumns) : pixivListMetricsDefaults.maxColumns,
    }
}

/**
 * 计算瀑布流列数与列宽。
 *
 * @param containerWidth 容器可用宽度
 * @param options 可注入的几何参数（最小列宽、间距、圆角、最大列数）
 * @returns 几何参数
 */
export function resolvePixivMasonryMetrics(
    containerWidth: number,
    options: PixivListMetricsOptions = {},
): PixivMasonryMetrics {
    const { minColumnWidth, gap, radius, maxColumns } = resolveMetricsOptions(options)
    const width = Number.isFinite(containerWidth) ? Math.max(0, containerWidth) : 0
    const columns = Math.max(
        1,
        Math.min(maxColumns, Math.floor((width + gap) / (minColumnWidth + gap))),
    )
    const columnWidth = Math.max(0, Math.floor((width - gap * (columns - 1)) / columns))
    return { columns, gap, columnWidth, radius }
}

/**
 * 计算作品卡矩阵的列数、间距与圆角。
 *
 * 列数与卡片宽度直接复用资产矩阵的公式（列数由目标边长反推、实际边长铺满整行），
 * 间距取自同档位的 matrixGap，圆角仍是内容卡片的 16；密档圆角由 matrixRadius 给出，
 * 供「瓦片不承载文字」的密集列表使用。
 *
 * @param containerWidth 容器可用宽度
 * @returns 矩阵几何参数
 */
export function resolvePixivGridMetrics(containerWidth: number): PixivGridMetrics {
    const width = Number.isFinite(containerWidth) ? Math.max(0, containerWidth) : 0
    const matrix = resolveMatrixMetrics({
        viewportWidth: width,
        gutter: 0,
        zoom: contentCardZoom,
    })
    return {
        columns: matrix.columns,
        gap: matrix.gap,
        tile: matrix.tile,
        radius: pixivCardRadius,
        denseRadius: matrixRadius(contentCardZoom),
    }
}

/**
 * 按系列序号排序作品。
 *
 * 系列页的篇章顺序由 series.order 决定，而不是抓取时间；
 * 没有系列信息（单篇或资料未补全）的作品排在最后，并保持输入顺序稳定。
 *
 * @param works 作品列表
 * @returns 排序后的新数组
 */
export function orderSeriesWorks<T extends { readonly series?: { readonly order: number } | null }>(
    works: readonly T[],
): T[] {
    return works
        .map((work, index) => ({ work, index }))
        .sort((left, right) => {
            const leftOrder = left.work.series?.order
            const rightOrder = right.work.series?.order
            if (leftOrder === undefined && rightOrder === undefined) {
                return left.index - right.index
            }
            if (leftOrder === undefined) {
                return 1
            }
            if (rightOrder === undefined) {
                return -1
            }
            return leftOrder - rightOrder || left.index - right.index
        })
        .map((entry) => entry.work)
}

/**
 * 把卡片依次放进当前最短的列。
 *
 * 与图库瀑布流同一套算法：瓦片高度由封面真实比例换算，追加新页只在列尾长出新卡，
 * 既有卡片的位置永远不变；图片加载前后也不会重排。
 *
 * @param items 卡片数据
 * @param metrics 几何参数
 * @returns 瓦片与画布高度
 */
export function buildPixivMasonry(
    items: readonly PixivCardItem[],
    metrics: PixivMasonryMetrics,
): PixivMasonryLayout {
    const heights = Array.from({ length: metrics.columns }, () => 0)
    const tiles: PixivMasonryTile[] = []
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        if (!item) {
            continue
        }
        const aspect = Math.min(maxAspect, Math.max(minAspect, item.coverAspect ?? fallbackAspect))
        const height = Math.max(1, Math.round(metrics.columnWidth / aspect))
        let target = 0
        for (let column = 1; column < heights.length; column += 1) {
            if ((heights[column] ?? 0) < (heights[target] ?? 0)) {
                target = column
            }
        }
        const y = heights[target] ?? 0
        tiles.push({
            item,
            index,
            x: target * (metrics.columnWidth + metrics.gap),
            y,
            width: metrics.columnWidth,
            height,
        })
        heights[target] = y + height + metrics.gap
    }
    const maxHeight = heights.reduce((max, value) => Math.max(max, value), 0)
    return {
        tiles,
        height: maxHeight > 0 ? Math.max(0, maxHeight - metrics.gap) : 0,
    }
}
