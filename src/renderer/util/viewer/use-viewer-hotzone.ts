/**
 * 查看器 WSAD 热区：叠加层点亮/淡出、图片原点与尺寸计算、按步长平移。
 */
import { computed, ref, type Ref, type ComputedRef } from 'vue'
import type { AssetSummary } from '../../contracts'
import { clampKeybindingStepPx } from '../keybinding-step'
import { nextHotzonePan } from '../hotzone-step'
import { viewerPanLimit } from '../viewer-zoom'

/** WSAD 热区在最后一次移动后继续显示的时间。 */
const hotzoneFlashMs = 420

/** 热区依赖。 */
export interface ViewerHotzoneOptions {
    /** 当前资产。 */
    readonly current: () => AssetSummary | null
    /** 是否视频。 */
    readonly isVideo: ComputedRef<boolean>
    /** 图片加载完成。 */
    readonly imageLoaded: Ref<boolean>
    /** 图片/画布节点。 */
    readonly imageEl: () => HTMLElement | null
    readonly canvasEl: Ref<HTMLElement | null>
    /** 表面变换状态。 */
    readonly scale: Ref<number>
    readonly rotation: Ref<number>
    readonly panX: Ref<number>
    readonly panY: Ref<number>
    readonly setPan: (x: number, y: number) => void
    /** 当前 WSAD 热区设置。 */
    readonly settings: () => { readonly enabled: boolean; readonly stepPx: number }
    /** 热区叠加层实例。 */
    readonly hotzone: Ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>
}

/** 创建 WSAD 热区组合式。 */
export function useViewerHotzone(options: ViewerHotzoneOptions) {
    const { imageEl, canvasEl, scale, rotation, panX, panY, imageLoaded } = options
    /** 热区可见开关：按下时点亮，静置一小段时间后自行淡出。 */
    const hotzoneVisible = ref(false)
    let hotzoneTimer: ReturnType<typeof setTimeout> | null = null
    /** 窗口/舞台尺寸变化版本号，用于让缓存的原点与显示尺寸失效。 */
    const geometryVersion = ref(0)
    const bumpGeometry = (): void => {
        geometryVersion.value += 1
    }
    if (typeof window !== 'undefined') {
        window.addEventListener('resize', bumpGeometry)
    }
    /** 图片未平移原点缓存：拖动平移时只做减法，不再每帧读取 getBoundingClientRect。 */
    let baseOriginCache: { key: string; left: number; top: number } | null = null

    /** 单轴可移动的屏幕像素上限。 */
    function hotzoneLimit(axis: 'x' | 'y'): number {
        const element = imageEl()
        const canvas = canvasEl.value
        if (!element || !canvas) {
            return 0
        }
        const swapped = Math.abs(rotation.value % 180) === 90
        const naturalWidth = swapped ? element.offsetHeight : element.offsetWidth
        const naturalHeight = swapped ? element.offsetWidth : element.offsetHeight
        return axis === 'x'
            ? viewerPanLimit(naturalWidth * scale.value, canvas.clientWidth)
            : viewerPanLimit(naturalHeight * scale.value, canvas.clientHeight)
    }

    /** 图片原点（未平移的左上角）在舞台坐标系里的位置。 */
    const imageOrigin = computed(() => {
        // 仅作为响应式依赖，不在此读取布局：模板另行加上 panX/panY。
        void panX.value
        void panY.value
        const element = imageEl()
        const canvas = canvasEl.value
        if (!element || !canvas) {
            baseOriginCache = null
            return { left: 0, top: 0 }
        }
        const key = `${options.current()?.id ?? ''}:${String(scale.value)}:${String(
            rotation.value,
        )}:${String(imageLoaded.value)}:${String(geometryVersion.value)}`
        if (baseOriginCache?.key === key) {
            return { left: baseOriginCache.left, top: baseOriginCache.top }
        }
        // 变换之后的位置减去当前平移量，得到拖动与热区共用的原点；只在几何变化时读取一次。
        const box = element.getBoundingClientRect()
        const view = canvas.getBoundingClientRect()
        baseOriginCache = {
            key,
            left: box.left - view.left - panX.value,
            top: box.top - view.top - panY.value,
        }
        return { left: baseOriginCache.left, top: baseOriginCache.top }
    })

    /** 热区叠加层的尺寸：图片未缩放时的显示框。 */
    const hotzoneWidth = computed(() => {
        // 图片加载完成前 offsetWidth 可能为 0，读 imageLoaded 以便加载后重算（UI-12）。
        void imageLoaded.value
        void geometryVersion.value
        return imageEl()?.offsetWidth ?? 0
    })
    const hotzoneHeight = computed(() => {
        void imageLoaded.value
        void geometryVersion.value
        return imageEl()?.offsetHeight ?? 0
    })

    /** 热区是否显示：图片、缩放开合与开关都满足，且近期被驱动过。 */
    const hotzoneActive = computed(
        () =>
            hotzoneVisible.value &&
            options.settings().enabled &&
            options.current() !== null &&
            !options.isVideo.value &&
            imageLoaded.value,
    )

    /** 让热区叠加层点亮，并重置淡出计时。 */
    function flashHotzone(): void {
        hotzoneVisible.value = true
        if (hotzoneTimer !== null) {
            clearTimeout(hotzoneTimer)
        }
        hotzoneTimer = setTimeout(() => {
            hotzoneVisible.value = false
            hotzoneTimer = null
        }, hotzoneFlashMs)
    }

    /** 沿屏幕方向平移一步，到达图片边界即停。 */
    function nudgeView(payload: { dx: number; dy: number }): void {
        const settings = options.settings()
        if (!settings.enabled || options.isVideo.value || options.current() === null) {
            return
        }
        flashHotzone()
        const element = imageEl()
        const canvas = canvasEl.value
        if (!element || !canvas) {
            return
        }
        const stepPx = clampKeybindingStepPx(settings.stepPx)
        const next = nextHotzonePan(
            { x: panX.value, y: panY.value },
            { dx: payload.dx, dy: payload.dy },
            stepPx,
            { x: hotzoneLimit('x'), y: hotzoneLimit('y') },
        )
        if (next.x === panX.value && next.y === panY.value) {
            return
        }
        options.setPan(next.x, next.y)
    }

    /** 组件卸载时清理淡出计时器。 */
    function disposeHotzone(): void {
        if (hotzoneTimer !== null) {
            clearTimeout(hotzoneTimer)
            hotzoneTimer = null
        }
        if (typeof window !== 'undefined') {
            window.removeEventListener('resize', bumpGeometry)
        }
        baseOriginCache = null
    }

    return {
        hotzoneActive,
        imageOrigin,
        hotzoneWidth,
        hotzoneHeight,
        flashHotzone,
        nudgeView,
        disposeHotzone,
    }
}
