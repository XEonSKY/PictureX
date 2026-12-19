/**
 * Pixiv 瀑布流的可见瓦片筛选。
 *
 * 瀑布流保留完整几何与画布高度，只在滚动时按纵向区间裁剪要挂到 DOM 的瓦片；
 * 纯函数只依赖坐标，便于单测。
 */

/** 能够按纵向区间裁剪的瀑布流瓦片。 */
export interface PixivMasonryBand {
    /** 距画布顶部的像素 */
    readonly y: number
    /** 瓦片高度（px） */
    readonly height: number
}

/**
 * 按纵坐标升序排列瓦片。
 *
 * 滚动帧内需要按 y 二分查找可见瓦片，先排一次序避免每帧重排。
 *
 * @param tiles 全部瓦片
 * @returns 按 y 升序的新数组，不修改入参
 */
export function orderPixivMasonryTiles<T extends PixivMasonryBand>(tiles: readonly T[]): T[] {
    return [...tiles].sort((left, right) => left.y - right.y)
}

/**
 * 筛选与可见纵向区间相交的瀑布流瓦片。
 *
 * 入参瓦片必须已按 y 升序排列（见 `orderPixivMasonryTiles`）；
 * 先二分定位第一张与视口顶部附近相交的瓦片，再顺序收集到底部缓冲区。
 *
 * @param orderedTiles 已按 y 升序排列的瓦片
 * @param scrollTop 相对画布顶部的滚动偏移（px）
 * @param viewportHeight 可视区高度（px）
 * @param overscan 视口上下额外保留的缓冲高度（px）
 * @returns 需要渲染的瓦片，保持入参顺序
 */
export function visiblePixivMasonryTiles<T extends PixivMasonryBand>(
    orderedTiles: readonly T[],
    scrollTop: number,
    viewportHeight: number,
    overscan: number,
): T[] {
    if (orderedTiles.length === 0) {
        return []
    }
    const top = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0)
    const height = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0
    const buffer = Number.isFinite(overscan) ? Math.max(0, overscan) : 0
    const topEdge = top - buffer
    let low = 0
    let high = orderedTiles.length
    while (low < high) {
        const middle = (low + high) >> 1
        const tile = orderedTiles[middle]
        if (tile && tile.y + tile.height < topEdge) {
            low = middle + 1
        } else {
            high = middle
        }
    }
    const bottomEdge = top + height + buffer
    const visible: T[] = []
    for (let index = low; index < orderedTiles.length; index += 1) {
        const tile = orderedTiles[index]
        if (!tile || tile.y > bottomEdge) {
            break
        }
        visible.push(tile)
    }
    return visible
}
