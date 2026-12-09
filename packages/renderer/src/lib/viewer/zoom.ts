import { clampViewerScale, MAX_VIEWER_SCALE, MIN_VIEWER_SCALE } from '../viewer-zoom'

/**
 * 缩放档位（倍率）。
 *
 * Ctrl+滚轮与双击在档位间吸附，避免停在 172.8%、207.36% 这类数字上；
 * 普通滚轮仍是连续乘法，方便粗调。
 */
const VIEWER_ZOOM_LADDER: readonly number[] = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 8]

/**
 * 判断一次滚轮事件是否应该缩放。
 *
 * 触控板双指滑动在浏览器里表现为像素级、横向为主或极小步长的 wheel 事件，
 * 它应当用于滚动/翻页而不是缩放；鼠标滚轮与捏合（浏览器把 pinch 映射成 ctrlKey）才缩放。
 *
 * @param event 滚轮事件（只需方向与修饰键）
 * @returns 应缩放时为 true
 */
export function shouldZoomOnWheel(event: {
    ctrlKey: boolean
    deltaX: number
    deltaY: number
    deltaMode: number
}): boolean {
    if (event.ctrlKey) {
        return true
    }
    // deltaMode 0 是像素模式；触控板的小步长横向滑动不应触发缩放。
    return !(
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
        (event.deltaMode === 0 && Math.abs(event.deltaY) < 12)
    )
}

/**
 * 取缩放档位中的上一档或下一档。
 *
 * 当前值不在档位上时按区间取；已在两端则停在端点。
 *
 * @param current 当前倍率
 * @param direction 放大或缩小
 * @returns 吸附后的倍率
 */
export function nextZoomLadder(current: number, direction: 'in' | 'out'): number {
    const value = clampViewerScale(current)
    const ladder = VIEWER_ZOOM_LADDER
    if (direction === 'in') {
        for (const step of ladder) {
            if (step > value + 0.001) {
                return clampViewerScale(step)
            }
        }
        return MAX_VIEWER_SCALE
    }
    for (let index = ladder.length - 1; index >= 0; index -= 1) {
        const step = ladder[index]
        if (step !== undefined && step < value - 0.001) {
            return clampViewerScale(step)
        }
    }
    return MIN_VIEWER_SCALE
}
