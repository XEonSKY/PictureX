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
    let controlPressed = false
    let wheelAttached = false

    /**
     * 仅在按住 Ctrl 时挂载非 passive 的 wheel 监听：普通滚动保持浏览器 passive 快路径，
     * 不会因为整块区域存在非 passive 监听而拖慢合成线程滚动。
     *
     * @returns 无
     */
    function syncWheelListener(): void {
        const element = scroller.value
        if (!element) {
            return
        }
        if (controlPressed && !wheelAttached) {
            element.addEventListener('wheel', onWheel, { passive: false })
            wheelAttached = true
        } else if (!controlPressed && wheelAttached) {
            element.removeEventListener('wheel', onWheel)
            wheelAttached = false
        }
    }

    function onControlKeyDown(event: KeyboardEvent): void {
        if (event.key === 'Control') {
            controlPressed = true
            syncWheelListener()
        }
    }

    function onControlKeyUp(event: KeyboardEvent): void {
        if (event.key === 'Control') {
            controlPressed = false
            syncWheelListener()
        }
    }

    function onWindowBlur(): void {
        controlPressed = false
        syncWheelListener()
    }

    /** 绑定 Ctrl 键生命周期监听；组件挂载时调用。 */
    function attachZoomWheel(): void {
        syncWheelListener()
        window.addEventListener('keydown', onControlKeyDown)
        window.addEventListener('keyup', onControlKeyUp)
        window.addEventListener('blur', onWindowBlur)
    }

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
        // 一次性提交目标档位，下一帧只读一次新高度并修正滚动锚点；
        // 不再逐帧改写 zoom/scrollTop 触发整页 reflow。
        zoom.value = target
        tierWidth.value = options.displayWidth()
        zoomFrame = requestAnimationFrame(() => {
            zoomFrame = null
            const after = options.contentHeight()
            element.scrollTop = Math.max(0, ratio * after - options.viewportHeight() / 2)
            scrollTop.value = element.scrollTop
            zooming.value = false
        })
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
        window.removeEventListener('keydown', onControlKeyDown)
        window.removeEventListener('keyup', onControlKeyUp)
        window.removeEventListener('blur', onWindowBlur)
        if (wheelAttached) {
            scroller.value?.removeEventListener('wheel', onWheel)
            wheelAttached = false
        }
        if (zoomFrame !== null) {
            cancelAnimationFrame(zoomFrame)
            zoomFrame = null
        }
    }

    return { setZoom, attachZoomWheel, disposeZoom }
}
