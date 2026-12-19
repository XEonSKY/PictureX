import type { PositionedAsset } from './types'

/** 缩放 100% 时的瓦片边长。 */
const baseTile = 128

/** 缩放 50% 时的瓦片边长，也是最小边长。 */
const minTile = 64

/** 矩阵几何参数。 */
export interface MatrixMetrics {
    /** 列数 */
    readonly columns: number
    /** 瓦片间距 */
    readonly gap: number
    /** 瓦片边长 */
    readonly tile: number
    /** 行距（边长 + 间距） */
    readonly stride: number
    /** 瓦片圆角 */
    readonly radius: number
}

/**
 * 按缩放比例换算矩阵间距。
 *
 * 极密档（≤50%）只留 1px 分隔缝：上千个瓦片时靠这 1px 才能看清每张图的范围，
 * 归零会糊成一片，放大到 8px 又会让小格子显得更碎。
 *
 * @param zoom 缩放比例
 * @returns 间距像素
 */
export function matrixGap(zoom: number): number {
    if (zoom <= 0.5) {
        return 1
    }
    if (zoom <= 0.75) {
        return 2
    }
    if (zoom <= 1.25) {
        return 4
    }
    if (zoom <= 2) {
        return 6
    }
    return 8
}

/**
 * 按缩放比例换算瓦片圆角。
 *
 * @param zoom 缩放比例
 * @returns 圆角像素
 */
export function matrixRadius(zoom: number): number {
    if (zoom <= 0.5) {
        return 0
    }
    if (zoom <= 1) {
        return 8
    }
    return 12
}

/**
 * 计算矩阵列数与瓦片边长。
 *
 * 列数由目标边长反推，实际边长再把整行铺满：窗口宽度变化时列数整档跳变，
 * 瓦片边长连续变化，视觉上比「边长固定、右侧留空」稳定得多。
 *
 * @param input 视口宽度、页面边距与缩放比例
 * @returns 几何参数
 */
export function resolveMatrixMetrics(input: {
    viewportWidth: number
    gutter: number
    zoom: number
}): MatrixMetrics {
    const gap = matrixGap(input.zoom)
    const available = Math.max(0, input.viewportWidth - input.gutter * 2)
    const target = Math.max(minTile, Math.round(baseTile * input.zoom))
    const columns = Math.max(1, Math.floor((available + gap) / (target + gap)))
    const tile = Math.max(0, Math.floor((available - gap * (columns - 1)) / columns))
    return { columns, gap, tile, stride: tile + gap, radius: matrixRadius(input.zoom) }
}

/**
 * 计算矩阵画布总高度。
 *
 * @param metrics 几何参数
 * @param total 当前过滤条件下的资产总数
 * @param gutter 页面边距
 * @returns 画布高度
 */
export function matrixContentHeight(metrics: MatrixMetrics, total: number, gutter: number): number {
    const rows = Math.ceil(Math.max(0, total) / metrics.columns)
    if (rows <= 0) {
        return gutter * 2
    }
    return rows * metrics.stride - metrics.gap + gutter * 2
}

/**
 * 计算矩阵已加载部分的高度，用于分页触发与加载提示定位。
 *
 * @param metrics 几何参数
 * @param count 已加载数量
 * @param gutter 页面边距
 * @returns 已加载高度
 */
export function matrixLoadedHeight(metrics: MatrixMetrics, count: number, gutter: number): number {
    return matrixContentHeight(metrics, count, gutter)
}

/**
 * 计算需要渲染的行区间。
 *
 * @param input 几何参数、滚动位置、视口高度、缓冲与已加载数量
 * @returns 起始行（含）与结束行（不含）
 */
export function matrixVisibleRange(input: {
    metrics: MatrixMetrics
    scrollTop: number
    viewportHeight: number
    overscan: number
    count: number
}): { startRow: number; endRow: number } {
    const { metrics, overscan } = input
    const rows = Math.ceil(Math.max(0, input.count) / metrics.columns)
    const stride = Math.max(1, metrics.stride)
    const startRow = Math.max(0, Math.floor((input.scrollTop - overscan) / stride))
    const endRow = Math.min(
        rows,
        Math.ceil((input.scrollTop + input.viewportHeight + overscan) / stride),
    )
    return { startRow, endRow }
}

/**
 * 生成矩阵可见瓦片。
 *
 * @param input 资产列表、几何参数、页面边距、行区间与列表起始下标
 * @returns 带绝对坐标的瓦片
 */
export function matrixTiles(input: {
    items: readonly PositionedAsset['item'][]
    metrics: MatrixMetrics
    gutter: number
    startRow: number
    endRow: number
    /** 当前窗口在完整列表中的起始下标；省略时从 0 开始 */
    offset?: number
}): PositionedAsset[] {
    const { metrics } = input
    const result: PositionedAsset[] = []
    const offset = Math.max(0, input.offset ?? 0)
    const startIndex = Math.max(input.startRow * metrics.columns, offset)
    const endIndex = Math.min(offset + input.items.length, input.endRow * metrics.columns)
    for (let absolute = startIndex; absolute < endIndex; absolute += 1) {
        const item = input.items[absolute - offset]
        if (!item) {
            continue
        }
        const row = Math.floor(absolute / metrics.columns)
        const column = absolute % metrics.columns
        result.push({
            item,
            index: absolute - offset,
            x: input.gutter + column * metrics.stride,
            y: input.gutter + row * metrics.stride,
            width: metrics.tile,
            height: metrics.tile,
        })
    }
    return result
}
