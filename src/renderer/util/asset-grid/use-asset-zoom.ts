/**
 * 矩阵布局的缩放过渡：切档时保持窗口中心锚点，结束后立刻提交清晰档位。
 */
import { type Ref } from 'vue'
import { snapGridZoom, stepGridZoom } from './use-grid-zoom'

/** 缩放过渡组合式输入。 */
export interface AssetZoomAnimationOptions {
    /** 滚动容器。 */
    readonly scroller: Ref<HTMLElement | null>
    /** 视口高度。 */
    readonly viewportHeight: () => number
    /** 画布内容高度。 */
    readonly contentHeight: () => number
    /** 当前布局显示宽度。 */
    readonly displayWidth: () => number
    /** 档位基准宽度。 */
    readonly tierWidth: Ref<number>
    /** 当前缩放比例。 */
    readonly zoom: Ref<number>
    /** 是否处于缩放过渡中。 */
    readonly zooming: Ref<boolean>
    /** 滚动偏移。 */
    readonly scrollTop: Ref<number>
    /** 当前布局（仅矩阵响应 Ctrl+滚轮）。 */
    readonly layout: () => string
    /** 系统是否要求减少动态效果。 */
    readonly prefersReducedMotion: () => boolean
}

/** 创建矩阵缩放动画组合式。 */
export function useAssetZoomAnimation(options: AssetZoomAnimationOptions) {
    const { scroller, tierWidth, zoom, zooming, scrollTop } = options
    /** 矩阵缩放动画帧。 */
    let zoomFrame: number | null = null

    /**
     * 切到指定缩放档并保持窗口中心锚点。
     *
     * @param next 目标比例
     * @returns 无
     */
    function setZoom(next: number): void {
        const target = snapGridZoom(next)
        if (target === zoom.value) {
            return
        }
        const element = scroller.value
        if (!element || options.prefersReducedMotion()) {
            zoom.value = target
            tierWidth.value = options.displayWidth()
            return
        }
        zooming.value = true
        if (zoomFrame !== null) {
            cancelAnimationFrame(zoomFrame)
        }
        const before = options.contentHeight()
        const anchor = element.scrollTop + options.viewportHeight() / 2
        const ratio = anchor / Math.max(1, before)
        const from = zoom.value
        const startedAt = performance.now()
        const durationMs = 180
        const step = (now: number): void => {
            const progress = Math.min(1, (now - startedAt) / durationMs)
            const eased = 1 - Math.pow(1 - progress, 3)
            zoom.value = from + (target - from) * eased
            const after = options.contentHeight()
            element.scrollTop = Math.max(0, ratio * after - options.viewportHeight() / 2)
            scrollTop.value = element.scrollTop
            if (progress < 1) {
                zoomFrame = requestAnimationFrame(step)
                return
            }
            zoom.value = target
            // 缩放结束后立刻提交目标档位，缩略图尽快换成清晰版本，避免长时间糊图。
            tierWidth.value = options.displayWidth()
            zooming.value = false
            zoomFrame = null
        }
        zoomFrame = requestAnimationFrame(step)
    }

    /**
     * Ctrl+滚轮缩放矩阵。
     *
     * @param event 滚轮事件
     * @returns 无
     */
    function onWheel(event: WheelEvent): void {
        if (options.layout() !== 'grid' || !event.ctrlKey) {
            return
        }
        event.preventDefault()
        setZoom(stepGridZoom(zoom.value, event.deltaY < 0 ? 1 : -1))
    }

    /** 组件卸载时取消动画帧。 */
    function disposeZoom(): void {
        if (zoomFrame !== null) {
            cancelAnimationFrame(zoomFrame)
            zoomFrame = null
        }
    }

    return { setZoom, onWheel, disposeZoom }
}
