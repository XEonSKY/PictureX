/**
 * WSAD 热区的平移步进。
 *
 * 步长单位是屏幕像素，与缩放无关：同样的按键在任何缩放级别下移动的距离一致。
 * 平移量到达内容边界即停，不越界也不回弹，边界算法与拖动共用 lib/viewer-zoom。
 */

/** 一次平移的最小结果，避免浮点累加产生的噪声。 */
export interface HotzonePanOffset {
    /** 横向平移量（屏幕像素）。 */
    x: number
    /** 纵向平移量（屏幕像素）。 */
    y: number
}

/** 热区方向：每个分量取 -1、0、1。 */
export interface HotzoneDirection {
    /** 横向方向：-1 向左、1 向右。 */
    dx: number
    /** 纵向方向：-1 向上、1 向下。 */
    dy: number
}

/** 单轴可移动上限。 */
export interface HotzonePanLimits {
    /** 横向上限（屏幕像素，取绝对值）。 */
    x: number
    /** 纵向上限（屏幕像素，取绝对值）。 */
    y: number
}

/**
 * 把单轴数值夹进 [-limit, limit]；上限非法时按 0 处理。
 *
 * @param value 目标值
 * @param limit 上限绝对值
 * @returns 夹紧后的值
 */
function clampAxis(value: number, limit: number): number {
    const bounded = Number.isFinite(limit) ? Math.abs(limit) : 0
    if (!Number.isFinite(value)) {
        return 0
    }
    return Math.min(bounded, Math.max(-bounded, value))
}

/**
 * 按方向与步长推进平移量，到达边界即停。
 *
 * 方向分量为 0 的轴保持原值；步长非法时不动，避免出现 NaN 平移。
 *
 * @param current 当前平移量
 * @param direction 屏幕方向
 * @param stepPx 单步屏幕像素
 * @param limits 单轴可移动上限
 * @returns 新的平移量
 */
export function nextHotzonePan(
    current: HotzonePanOffset,
    direction: HotzoneDirection,
    stepPx: number,
    limits: HotzonePanLimits,
): HotzonePanOffset {
    if (!Number.isFinite(stepPx) || stepPx === 0) {
        return { x: current.x, y: current.y }
    }
    return {
        x: clampAxis(current.x + direction.dx * stepPx, limits.x),
        y: clampAxis(current.y + direction.dy * stepPx, limits.y),
    }
}
