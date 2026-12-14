/**
 * 框选命中的纯几何计算。
 *
 * 与 DOM 解耦：瓦片位置由布局几何给出，框选矩形也在画布坐标系里，
 * 因此虚拟滚动只渲染部分瓦片时也能正确判断可见区域的命中。
 */

/** 画布坐标系中的矩形。 */
export interface MarqueeRect {
    /** 左边界 */
    readonly left: number
    /** 上边界 */
    readonly top: number
    /** 右边界 */
    readonly right: number
    /** 下边界 */
    readonly bottom: number
}

/** 带下标与范围的画布瓦片。 */
export interface MarqueeTile extends MarqueeRect {
    /** 在已加载列表中的下标 */
    readonly index: number
}

/**
 * 把两个对角点归一化成矩形。
 *
 * @param startX 起点横坐标
 * @param startY 起点纵坐标
 * @param endX 终点横坐标
 * @param endY 终点纵坐标
 * @returns 左上/右下归一化后的矩形
 */
export function normalizeMarquee(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
): MarqueeRect {
    return {
        left: Math.min(startX, endX),
        top: Math.min(startY, endY),
        right: Math.max(startX, endX),
        bottom: Math.max(startY, endY),
    }
}

/**
 * 判断两个矩形是否相交（含边界）。
 *
 * @param a 矩形 A
 * @param b 矩形 B
 * @returns 相交时为 true
 */
export function marqueeIntersects(a: MarqueeRect, b: MarqueeRect): boolean {
    return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top
}

/**
 * 找出与框选矩形相交的瓦片下标。
 *
 * @param tiles 已加载瓦片的画布矩形
 * @param rect 框选矩形
 * @returns 命中的下标，按输入顺序
 */
export function marqueeHitIndices(tiles: readonly MarqueeTile[], rect: MarqueeRect): number[] {
    const hits: number[] = []
    for (const tile of tiles) {
        if (marqueeIntersects(tile, rect)) {
            hits.push(tile.index)
        }
    }
    return hits
}
