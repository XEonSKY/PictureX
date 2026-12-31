import type { PositionedAsset } from './types'

/** 最小列宽；列数按容器宽度整除。 */
const minColumnWidth = 200

/** 瀑布流固定列间距。 */
const columnGap = 12

/** 尺寸缺失或仍是 1×1 占位时的回落比例，避免整屏退化成等宽方块。 */
const fallbackAspect = 0.75

/** 瀑布流几何参数。 */
export interface MasonryMetrics {
    /** 列数 */
    readonly columns: number
    /** 列间距 */
    readonly gap: number
    /** 列宽 */
    readonly columnWidth: number
    /** 瓦片圆角 */
    readonly radius: number
}

/** 瀑布流几何计算结果。 */
export interface MasonryGeometry {
    /** 全部已加载瓦片 */
    readonly tiles: PositionedAsset[]
    /** 按纵向位置排好序的瓦片，供可见区间二分查找直接使用 */
    readonly orderedTiles: PositionedAsset[]
    /** 已加载部分的高度 */
    readonly loadedHeight: number
    /** 单张瓦片的平均占位高度（含间距），用于估算未加载部分 */
    readonly averageHeight: number
}

/** 平移结果缓存：同一 base 几何与偏移在连续滚动帧内复用同一份结果。 */
const shiftedCache = new WeakMap<MasonryGeometry, Map<number, MasonryGeometry>>()

/**
 * 计算瀑布流列数与列宽。
 *
 * @param input 视口宽度与页面边距
 * @returns 几何参数
 */
export function resolveMasonryMetrics(input: {
    viewportWidth: number
    gutter: number
}): MasonryMetrics {
    const available = Math.max(0, input.viewportWidth - input.gutter * 2)
    const columns = Math.max(1, Math.floor((available + columnGap) / (minColumnWidth + columnGap)))
    const columnWidth = Math.max(0, Math.floor((available - columnGap * (columns - 1)) / columns))
    return { columns, gap: columnGap, columnWidth, radius: 12 }
}

/**
 * 把资产依次放进最短的列，得到瀑布流几何。
 *
 * 宽高比按 0.5–2.2 夹紧：极端长图在瀑布流里会铺满一整屏，夹紧后仍保留比例感。
 *
 * @param items 已加载资产
 * @param metrics 几何参数
 * @param gutter 横向页面边距与底部留白
 * @param topOffset 窗口之前已跳过的内容高度（像素）
 * @returns 瓦片、已加载高度与平均高度
 */
export function buildMasonryGeometry(
    items: readonly PositionedAsset['item'][],
    metrics: MasonryMetrics,
    gutter: number,
    topOffset = 0,
): MasonryGeometry {
    const configKey = `${String(metrics.columns)}:${String(metrics.gap)}:${String(metrics.columnWidth)}:${String(gutter)}:${String(topOffset)}`
    const reusable =
        masonryCache !== null &&
        masonryCache.configKey === configKey &&
        masonryCache.items.length <= items.length &&
        masonryCache.items.every((item, index) => item === items[index])
            ? masonryCache
            : null
    const heights = reusable
        ? [...reusable.heights]
        : Array.from({ length: metrics.columns }, () => topOffset)
    const tiles: PositionedAsset[] = reusable ? [...reusable.tiles] : []
    const startIndex = reusable ? reusable.items.length : 0
    const addedTiles: PositionedAsset[] = []
    for (let index = startIndex; index < items.length; index += 1) {
        const item = items[index]
        if (!item) {
            continue
        }
        const hasKnownAspect = item.width > 1 && item.height > 1
        const ratio = hasKnownAspect ? item.width / item.height : fallbackAspect
        const height = Math.round(metrics.columnWidth / Math.min(2.2, Math.max(0.5, ratio)))
        let target = 0
        for (let column = 1; column < heights.length; column += 1) {
            if ((heights[column] ?? 0) < (heights[target] ?? 0)) {
                target = column
            }
        }
        const y = heights[target] ?? topOffset
        const tile: PositionedAsset = {
            item,
            index,
            x: gutter + target * (metrics.columnWidth + metrics.gap),
            y,
            width: metrics.columnWidth,
            height,
        }
        tiles.push(tile)
        addedTiles.push(tile)
        heights[target] = y + height + metrics.gap
    }
    const maxHeight = heights.reduce((max, value) => Math.max(max, value), 0)
    const loadedHeight = maxHeight > 0 ? maxHeight - metrics.gap + gutter : gutter
    const averageHeight =
        tiles.length > 0
            ? tiles.reduce((sum, tile) => sum + tile.height + metrics.gap, 0) / tiles.length
            : (metrics.columnWidth + metrics.gap) * 1.2
    // 排一次序，滚动帧内的可见裁剪直接二分，不用每帧重排上千个瓦片。
    const orderedTiles = reusable
        ? mergeOrderedTiles(
              reusable.orderedTiles,
              [...addedTiles].sort((left, right) => left.y - right.y),
          )
        : [...tiles].sort((left, right) => left.y - right.y)
    masonryCache = { configKey, items: [...items], heights, tiles, orderedTiles }
    return { tiles, orderedTiles, loadedHeight, averageHeight }
}

/** 上一次瀑布流几何的前缀缓存：分页追加时只计算新增瓦片并归并有序列表。 */
let masonryCache: {
    readonly configKey: string
    readonly items: readonly PositionedAsset['item'][]
    readonly heights: number[]
    readonly tiles: PositionedAsset[]
    readonly orderedTiles: PositionedAsset[]
} | null = null

/**
 * 归并两个已按 y 排序的瓦片列表。
 *
 * @param left 旧有序瓦片
 * @param right 新有序瓦片
 * @returns 合并后的有序瓦片
 */
function mergeOrderedTiles(
    left: readonly PositionedAsset[],
    right: readonly PositionedAsset[],
): PositionedAsset[] {
    const merged: PositionedAsset[] = []
    let i = 0
    let j = 0
    while (i < left.length && j < right.length) {
        const a = left[i]!
        const b = right[j]!
        if (a.y <= b.y) {
            merged.push(a)
            i += 1
        } else {
            merged.push(b)
            j += 1
        }
    }
    while (i < left.length) merged.push(left[i++]!)
    while (j < right.length) merged.push(right[j++]!)
    return merged
}

/**
 * 把 base 几何整体平移到指定窗口偏移，得到与重新计算完全一致的结果。
 *
 * 列分配只取决于资产顺序与列宽，与 topOffset 无关：带偏移的几何等于
 * base 几何的 y 与 loadedHeight 加同一偏移，因此复用 base 结果即可，
 * 不必把整轮瓦片分配与排序再跑一遍。
 *
 * @param geometry topOffset = 0 的 base 几何
 * @param offset 窗口之前已跳过的内容高度（像素）
 * @returns 平移后的几何结果
 */
export function shiftMasonryGeometry(geometry: MasonryGeometry, offset: number): MasonryGeometry {
    if (offset === 0) {
        return geometry
    }
    const cached = shiftedCache.get(geometry)?.get(offset)
    if (cached) {
        return cached
    }
    const tiles = geometry.tiles.map((tile) => ({ ...tile, y: tile.y + offset }))
    const orderedTiles = geometry.orderedTiles.map((tile) => ({ ...tile, y: tile.y + offset }))
    const shifted: MasonryGeometry = {
        tiles,
        orderedTiles,
        loadedHeight: geometry.loadedHeight + offset,
        averageHeight: geometry.averageHeight,
    }
    let perOffset = shiftedCache.get(geometry)
    if (!perOffset) {
        perOffset = new Map()
        shiftedCache.set(geometry, perOffset)
    }
    perOffset.set(offset, shifted)
    return shifted
}

/**
 * 估算瀑布流画布总高度：已加载部分按实际高度，其余按平均高度换算。
 *
 * @param input 几何结果、列数与剩余数量
 * @returns 画布高度
 */
export function masonryContentHeight(input: {
    loadedHeight: number
    averageHeight: number
    columns: number
    remaining: number
}): number {
    if (input.remaining <= 0) {
        return input.loadedHeight
    }
    return input.loadedHeight + (input.remaining * input.averageHeight) / Math.max(1, input.columns)
}

/**
 * 按纵向位置裁剪可见瓦片。
 *
 * 先按 y 排序再二分，滚到列表中部时只遍历视口内的一小段，不做全量比较。
 *
 * @param tiles 全部已加载瓦片
 * @param scrollTop 滚动位置
 * @param viewportHeight 视口高度
 * @param overscan 上下缓冲
 * @param sorted 传入的瓦片是否已按 y 排序（几何结果里的 orderedTiles）
 * @returns 可见瓦片
 */
export function masonryVisibleTiles(
    tiles: readonly PositionedAsset[],
    scrollTop: number,
    viewportHeight: number,
    overscan: number,
    sorted = false,
): PositionedAsset[] {
    if (tiles.length === 0) {
        return []
    }
    const ordered = sorted ? tiles : [...tiles].sort((left, right) => left.y - right.y)
    const top = scrollTop - overscan
    let low = 0
    let high = ordered.length
    while (low < high) {
        const middle = (low + high) >> 1
        const tile = ordered[middle]
        if (tile && tile.y + tile.height < top) {
            low = middle + 1
        } else {
            high = middle
        }
    }
    const bottom = scrollTop + viewportHeight + overscan
    const result: PositionedAsset[] = []
    for (let index = low; index < ordered.length; index += 1) {
        const tile = ordered[index]
        if (!tile || tile.y > bottom) {
            break
        }
        result.push(tile)
    }
    return result
}
