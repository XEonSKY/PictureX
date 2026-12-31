import { ref, type Ref } from 'vue'
import {
    mapToImagePixel,
    probeSurface,
    type PixelProbeSample,
    type ProbeSurface,
} from './pixel-probe'
import { naturalHeightOf, naturalWidthOf } from './media-size'

/**
 * 取色采样缓存的最大边长：取色只做坐标映射与单像素读取，1024 已足够，
 * 同时把 4K 图的离屏像素缓存从约 64MB 降到约 4MB，避免主线程卡顿与内存尖峰。
 */
const probeMaxSide = 1024

/** 取色组合式函数的依赖。 */
export interface ViewerPixelProbeOptions {
    /** 当前承载画面的节点；动图解码后是画布，其余情况是原生图片 */
    readonly image: Ref<HTMLElement | null>
}

/** 取色状态与操作。 */
export interface ViewerPixelProbeState {
    /** 取色模式是否开启 */
    readonly on: Ref<boolean>
    /** 当前取样结果；指针在图片外时为 null */
    readonly sample: Ref<PixelProbeSample | null>
    /** 取色提示跟随的视口坐标 */
    readonly point: Ref<{ x: number; y: number } | null>
    /** 切换取色模式并按需建立像素缓存 */
    readonly toggle: () => void
    /** 关闭取色并清理缓存 */
    readonly stop: () => void
    /** 指针移动时取样 */
    readonly onMove: (event: PointerEvent) => void
    /** 换图时清空当前取样，缓存等下次开启取色再建 */
    readonly reset: () => void
}

/**
 * 查看器的像素取色。
 *
 * 开启时把当前画面画到离屏画布并按 4096 上限缩放，之后指针移动只读缓存；
 * 缓存与指针事件都在这里，组件只负责把 `onMove` 接到舞台上。
 *
 * @param options 画面节点
 * @returns 取色状态与操作
 */
export function useViewerPixelProbe(options: ViewerPixelProbeOptions): ViewerPixelProbeState {
    const on = ref(false)
    const sample = ref<PixelProbeSample | null>(null)
    const point = ref<{ x: number; y: number } | null>(null)

    /** 原图像素缓存；null 表示当前图不可取样。 */
    let surface: ProbeSurface | null = null
    /** 缓存相对原图的缩放比。 */
    let scale = 1
    /** 最近一次待处理指针事件；rAF 内只采样最后一帧位置。 */
    let pendingMove: PointerEvent | null = null
    /** 待执行的采样帧。 */
    let sampleFrame: number | null = null

    /** 清空待执行的 rAF 采样。 */
    function cancelSampleFrame(): void {
        if (sampleFrame !== null) {
            cancelAnimationFrame(sampleFrame)
            sampleFrame = null
        }
        pendingMove = null
    }

    /**
     * 关闭取色并清理缓存。
     *
     * @returns 无
     */
    function stop(): void {
        cancelSampleFrame()
        on.value = false
        sample.value = null
        point.value = null
        surface = null
        scale = 1
    }

    /**
     * 清空当前取样结果，但保留已建立的像素缓存。
     *
     * 换图时调用：新图开启取色时会重新建缓存，旧坐标不能继续显示。
     *
     * @returns 无
     */
    function reset(): void {
        cancelSampleFrame()
        sample.value = null
        point.value = null
    }

    /**
     * 为当前画面建立像素缓存。
     *
     * @returns 无
     */
    function buildSurface(): void {
        const element = options.image.value
        surface = null
        scale = 1
        if (!(element instanceof HTMLImageElement || element instanceof HTMLCanvasElement)) {
            return
        }
        const naturalWidth = naturalWidthOf(element)
        const naturalHeight = naturalHeightOf(element)
        if (naturalWidth === 0 || naturalHeight === 0) {
            return
        }
        const ratio = Math.min(1, probeMaxSide / Math.max(naturalWidth, naturalHeight))
        const width = Math.max(1, Math.round(naturalWidth * ratio))
        const height = Math.max(1, Math.round(naturalHeight * ratio))
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d', { willReadFrequently: true })
        if (!context) {
            return
        }
        try {
            context.drawImage(element, 0, 0, width, height)
            const pixels = context.getImageData(0, 0, width, height)
            surface = probeSurface(pixels.data, width, height)
            scale = ratio
        } catch {
            // 跨源绘制失败（理论上不会发生）：取色静默不可用。
            surface = null
        }
    }

    /**
     * 切换取色模式。
     *
     * @returns 无
     */
    function toggle(): void {
        if (on.value) {
            stop()
            return
        }
        on.value = true
        buildSurface()
    }

    /**
     * 指针移动时取样。
     *
     * @param event 指针事件
     * @returns 无
     */
    function sampleAt(event: PointerEvent): void {
        if (!on.value) {
            return
        }
        const element = options.image.value
        if (!element || !surface) {
            return
        }
        const mapped = mapToImagePixel(
            element.getBoundingClientRect(),
            { width: naturalWidthOf(element), height: naturalHeightOf(element) },
            event.clientX,
            event.clientY,
        )
        if (!mapped) {
            reset()
            return
        }
        const sx = Math.min(surface.width - 1, Math.floor(mapped.x * scale))
        const sy = Math.min(surface.height - 1, Math.floor(mapped.y * scale))
        const pixel = surface.read(sx, sy)
        sample.value = {
            x: mapped.x,
            y: mapped.y,
            r: pixel.r,
            g: pixel.g,
            b: pixel.b,
            a: pixel.a,
        }
        point.value = { x: event.clientX, y: event.clientY }
    }

    /**
     * 指针移动只记录事件，真实取样合并到下一帧，避免每个 pointermove 都做布局读取与像素扫描。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onMove(event: PointerEvent): void {
        if (!on.value) {
            return
        }
        pendingMove = event
        if (sampleFrame !== null) {
            return
        }
        sampleFrame = requestAnimationFrame(() => {
            sampleFrame = null
            const pending = pendingMove
            pendingMove = null
            if (pending !== null) {
                sampleAt(pending)
            }
        })
    }

    return { on, sample, point, toggle, stop, onMove, reset }
}
