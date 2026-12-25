import { computed, ref, type ComputedRef, type Ref } from 'vue'
import {
    clampViewerPan,
    clampViewerScale,
    stepViewerScale,
    viewerPanLimit,
    VIEWER_ZOOM_FACTOR,
} from '../viewer-zoom'
import { nextZoomLadder, shouldZoomOnWheel } from './zoom'

/** 取景方式：适应窗口、填充窗口、1:1 像素、适应宽度。 */
export type ViewerFitMode = 'fit' | 'fill' | 'actual' | 'fit-width'

/** 指针静止多久后隐藏光标（毫秒）。 */
const VIEWER_IDLE_CURSOR_MS = 2000

/** 查看器舞台的取景参数。 */
export interface ViewerSurfaceOptions {
    /** 图片/媒体节点，变换直接写它的 style */
    image: () => HTMLElement | null | undefined
    /** 舞台节点，用于平移边界换算 */
    stage: () => HTMLElement | null | undefined
    /** 是否允许拖动；缺省为放大到 1 倍以上才允许 */
    canPan?: () => boolean
    /** 是否允许缩放、双击切换；缺省始终允许 */
    canZoom?: () => boolean
    /** Ctrl+滚轮是否吸附档位；缺省吸附 */
    snapZoom?: boolean
    /** 触控板横向滑动：-1 上一张，1 下一张 */
    onSwipe?: (direction: -1 | 1) => void
}

/** 查看器舞台的缩放/平移/旋转状态与交互。 */
export interface ViewerSurface {
    /** 当前倍率 */
    scale: Ref<number>
    /** 横向平移（屏幕像素） */
    panX: Ref<number>
    /** 纵向平移（屏幕像素） */
    panY: Ref<number>
    /** 顺时针旋转角度 */
    rotation: Ref<number>
    /** 是否正在拖动 */
    dragging: Ref<boolean>
    /** 当前取景方式 */
    fitMode: Ref<ViewerFitMode>
    /** 指针已静止：调用方据此隐藏光标 */
    pointerIdle: Ref<boolean>
    /** 与节点一致的、可直接绑定到其它图层的 transform 字符串 */
    transformStyle: ComputedRef<string>
    /** 立刻把变换写到节点 */
    syncTransform: () => void
    /** 合并到下一帧再写 */
    scheduleTransform: () => void
    /** 设置倍率；anchor 为视口坐标，用于指针锚点缩放 */
    setScale: (value: number, anchor?: { x: number; y: number }) => void
    /** 按乘法因子缩放 */
    zoomBy: (factor: number, anchor?: { x: number; y: number }) => void
    /** 切换取景方式并居中 */
    setFitMode: (mode: ViewerFitMode) => void
    /** 记录指针活动，重置静止计时 */
    notePointerActivity: () => void
    /** 回到 100% 并居中（保留旋转） */
    reset: () => void
    /** 清零旋转 */
    resetRotation: () => void
    /** 顺时针旋转 90° */
    rotate: () => void
    /** 按屏幕像素平移，并钳在边界内 */
    panBy: (dx: number, dy: number) => void
    /** 直接设置平移量并钳位 */
    setPan: (x: number, y: number) => void
    /** 单轴可移动上限（屏幕像素） */
    panLimit: (axis: 'x' | 'y') => number
    /** 滚轮缩放；事件被消费时返回 true */
    onWheel: (event: WheelEvent) => boolean
    /** 开始拖动 */
    onPointerDown: (event: PointerEvent) => void
    /** 双击在适应与 200% 之间切换 */
    onDoubleClick: (event: MouseEvent) => void
    /** 释放全局监听与帧句柄 */
    dispose: () => void
}

/**
 * 查看器舞台的公共状态机。
 *
 * 相册查看器、Pixiv 作品查看器与独立文件查看器共用这一份实现：
 * 倍率与平移的钳位、指针锚点缩放、拖动、双击与滚轮语义都只有一处；
 * 组件只提供节点与守卫条件，不再各写一套。
 *
 * @param options 节点访问器与守卫条件
 * @returns 缩放/平移/旋转状态与事件处理
 */
export function useViewerSurface(options: ViewerSurfaceOptions): ViewerSurface {
    const scale = ref(1)
    const panX = ref(0)
    const panY = ref(0)
    const rotation = ref(0)
    const dragging = ref(false)
    const fitMode = ref<ViewerFitMode>('fit')
    const pointerIdle = ref(false)

    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let panStart: {
        x: number
        y: number
        panX: number
        panY: number
        contentWidth: number
        contentHeight: number
        stageWidth: number
        stageHeight: number
    } | null = null
    let frame: number | null = null

    /** 与图片节点同步的 transform：对比层等叠加图层复用同一份取景。 */
    const transformStyle = computed(
        () =>
            `translate3d(${String(panX.value)}px, ${String(panY.value)}px, 0) scale(${String(
                scale.value,
            )}) rotate(${String(rotation.value)}deg)`,
    )

    const canZoom = (): boolean => options.canZoom?.() ?? true
    const canPan = (): boolean => options.canPan?.() ?? scale.value > 1

    /** 把变换直接写到节点，拖动时不触发 Vue 重渲染。 */
    function syncTransform(): void {
        const element = options.image()
        if (!element) {
            return
        }
        element.style.transform = `translate3d(${String(panX.value)}px, ${String(panY.value)}px, 0) scale(${String(
            scale.value,
        )}) rotate(${String(rotation.value)}deg)`
    }

    /** 合并到下一帧写样式。 */
    function scheduleTransform(): void {
        if (frame !== null) {
            return
        }
        frame = requestAnimationFrame(() => {
            frame = null
            syncTransform()
        })
    }

    /** 把平移量钳进内容边界；旋转 90°/270° 时宽高互换。 */
    function clampPanToBounds(): void {
        const element = options.image()
        const stage = options.stage()
        if (!element || !stage) {
            panX.value = 0
            panY.value = 0
            return
        }
        const swapped = Math.abs(rotation.value % 180) === 90
        const contentWidth = (swapped ? element.offsetHeight : element.offsetWidth) * scale.value
        const contentHeight = (swapped ? element.offsetWidth : element.offsetHeight) * scale.value
        panX.value = clampViewerPan(panX.value, contentWidth, stage.clientWidth)
        panY.value = clampViewerPan(panY.value, contentHeight, stage.clientHeight)
    }

    /**
     * 设置倍率。
     *
     * @param value 目标倍率
     * @param anchor 指针视口坐标；给出时以该点为锚
     */
    function setScale(value: number, anchor?: { x: number; y: number }): void {
        const previous = scale.value
        const next = clampViewerScale(value)
        if (anchor && previous > 0 && next !== previous && next > 1) {
            const stage = options.stage()
            if (stage) {
                const rect = stage.getBoundingClientRect()
                const dx = anchor.x - (rect.left + rect.width / 2)
                const dy = anchor.y - (rect.top + rect.height / 2)
                const ratio = next / previous
                panX.value = panX.value * ratio + dx * (1 - ratio)
                panY.value = panY.value * ratio + dy * (1 - ratio)
            }
        }
        scale.value = next
        if (scale.value <= 1) {
            panX.value = 0
            panY.value = 0
        }
        clampPanToBounds()
        syncTransform()
    }

    /** 按乘法因子缩放。 */
    function zoomBy(factor: number, anchor?: { x: number; y: number }): void {
        setScale(stepViewerScale(scale.value, factor), anchor)
    }

    /**
     * 计算某种取景方式对应的倍率。
     *
     * transform 不影响布局尺寸，所以 offsetWidth/offsetHeight 始终是「适应窗口」时的尺寸，
     * 其余方式都以它为基准换算；旋转在这里不参与，用户的旋转在切图后另行归零。
     *
     * @param mode 取景方式
     * @returns 目标倍率；缺少节点或尺寸为 0 时返回 1
     */
    function fitModeScale(mode: ViewerFitMode): number {
        const element = options.image()
        const stage = options.stage()
        if (!element || !stage) {
            return 1
        }
        const width = element.offsetWidth
        const height = element.offsetHeight
        if (!width || !height) {
            return 1
        }
        if (mode === 'actual') {
            const natural = 'naturalWidth' in element ? Number(element.naturalWidth) : width
            return natural > 0 ? natural / width : 1
        }
        if (mode === 'fill') {
            return Math.max(stage.clientWidth / width, stage.clientHeight / height)
        }
        if (mode === 'fit-width') {
            return stage.clientWidth / width
        }
        return 1
    }

    /** 切换取景方式：重算倍率并回到中心。 */
    function setFitMode(mode: ViewerFitMode): void {
        fitMode.value = mode
        scale.value = clampViewerScale(fitModeScale(mode))
        panX.value = 0
        panY.value = 0
        clampPanToBounds()
        syncTransform()
    }

    /** 记录指针活动：重置静止计时，到期后置 pointerIdle。 */
    function notePointerActivity(): void {
        pointerIdle.value = false
        if (idleTimer !== null) {
            clearTimeout(idleTimer)
        }
        idleTimer = setTimeout(() => {
            idleTimer = null
            pointerIdle.value = true
        }, VIEWER_IDLE_CURSOR_MS)
    }

    /** 回到适应窗口并居中。 */
    function reset(): void {
        fitMode.value = 'fit'
        scale.value = 1
        panX.value = 0
        panY.value = 0
        syncTransform()
    }

    /** 清零旋转。 */
    function resetRotation(): void {
        rotation.value = 0
    }

    /** 顺时针旋转 90°；累加而不是取模，第四圈仍向前转。 */
    function rotate(): void {
        rotation.value += 90
        clampPanToBounds()
        syncTransform()
    }

    /** 按屏幕像素平移并钳位。 */
    function panBy(dx: number, dy: number): void {
        panX.value += dx
        panY.value += dy
        clampPanToBounds()
        syncTransform()
    }

    /** 直接设置平移量并钳位。 */
    function setPan(x: number, y: number): void {
        panX.value = x
        panY.value = y
        clampPanToBounds()
        syncTransform()
    }

    /** 单轴可移动上限。 */
    function panLimit(axis: 'x' | 'y'): number {
        const element = options.image()
        const stage = options.stage()
        if (!element || !stage) {
            return 0
        }
        const swapped = Math.abs(rotation.value % 180) === 90
        const contentWidth = (swapped ? element.offsetHeight : element.offsetWidth) * scale.value
        const contentHeight = (swapped ? element.offsetWidth : element.offsetHeight) * scale.value
        return axis === 'x'
            ? viewerPanLimit(contentWidth, stage.clientWidth)
            : viewerPanLimit(contentHeight, stage.clientHeight)
    }

    /**
     * 滚轮缩放。
     *
     * @param event 滚轮事件
     * @returns 是否消费了该事件
     */
    function onWheel(event: WheelEvent): boolean {
        if (!shouldZoomOnWheel(event)) {
            // 触控板横向滑动：识别逻辑已确认它不是缩放，这里直接接成翻页。
            if (Math.abs(event.deltaX) > Math.abs(event.deltaY) && Math.abs(event.deltaX) > 8) {
                options.onSwipe?.(event.deltaX > 0 ? 1 : -1)
            }
            return false
        }
        if (!canZoom()) {
            return false
        }
        const anchor = { x: event.clientX, y: event.clientY }
        if (event.ctrlKey && (options.snapZoom ?? true)) {
            setScale(nextZoomLadder(scale.value, event.deltaY < 0 ? 'in' : 'out'), anchor)
            return true
        }
        zoomBy(event.deltaY < 0 ? VIEWER_ZOOM_FACTOR : 1 / VIEWER_ZOOM_FACTOR, anchor)
        return true
    }

    /** 开始拖动；左键与中键都可以拖，中键顺手压掉浏览器的自动滚动。 */
    function onPointerDown(event: PointerEvent): void {
        if (event.button !== 0 && event.button !== 1) {
            return
        }
        if (!canZoom() || !canPan()) {
            return
        }
        if (event.button === 1) {
            event.preventDefault()
        }
        notePointerActivity()
        dragging.value = true
        // 拖动期间布局尺寸不变：只在按下时读取一次几何，避免每个 pointermove 强制布局。
        const element = options.image()
        const stage = options.stage()
        const swapped = Math.abs(rotation.value % 180) === 90
        const baseWidth = element ? (swapped ? element.offsetHeight : element.offsetWidth) : 0
        const baseHeight = element ? (swapped ? element.offsetWidth : element.offsetHeight) : 0
        panStart = {
            x: event.clientX,
            y: event.clientY,
            panX: panX.value,
            panY: panY.value,
            contentWidth: baseWidth * scale.value,
            contentHeight: baseHeight * scale.value,
            stageWidth: stage?.clientWidth ?? 0,
            stageHeight: stage?.clientHeight ?? 0,
        }
        window.addEventListener('pointermove', onPointerMove)
        window.addEventListener('pointerup', onPointerUp)
    }

    /** 拖动中实时钳位，松手不会停在越界位置。 */
    function onPointerMove(event: PointerEvent): void {
        if (!panStart) {
            return
        }
        panX.value = clampViewerPan(
            panStart.panX + (event.clientX - panStart.x),
            panStart.contentWidth,
            panStart.stageWidth,
        )
        panY.value = clampViewerPan(
            panStart.panY + (event.clientY - panStart.y),
            panStart.contentHeight,
            panStart.stageHeight,
        )
        scheduleTransform()
    }

    /** 结束拖动并释放监听。 */
    function onPointerUp(): void {
        panStart = null
        dragging.value = false
        if (frame !== null) {
            cancelAnimationFrame(frame)
            frame = null
        }
        syncTransform()
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
    }

    /**
     * 双击三态：适应 → 1:1 → 以点击点为锚放大一档 → 回到适应。
     *
     * 图片本身小于窗口时 1:1 与适应同值，这时直接从 200% 起步，避免双击无反馈。
     */
    function onDoubleClick(event: MouseEvent): void {
        if (!canZoom()) {
            return
        }
        const anchor = { x: event.clientX, y: event.clientY }
        const actual = fitModeScale('actual')
        if (scale.value <= 1.001) {
            if (actual > 1.001) {
                setFitMode('actual')
            } else {
                setScale(2, anchor)
            }
            return
        }
        if (actual > 1.001 && Math.abs(scale.value - actual) <= actual * 0.02) {
            setScale(actual * 2, anchor)
            return
        }
        reset()
    }

    /** 卸载时释放全局监听与未执行的帧。 */
    function dispose(): void {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        if (frame !== null) {
            cancelAnimationFrame(frame)
            frame = null
        }
        if (idleTimer !== null) {
            clearTimeout(idleTimer)
            idleTimer = null
        }
        panStart = null
        dragging.value = false
    }

    return {
        scale,
        panX,
        panY,
        rotation,
        dragging,
        fitMode,
        pointerIdle,
        transformStyle,
        syncTransform,
        scheduleTransform,
        setScale,
        zoomBy,
        setFitMode,
        notePointerActivity,
        reset,
        resetRotation,
        rotate,
        panBy,
        setPan,
        panLimit,
        onWheel,
        onPointerDown,
        onDoubleClick,
        dispose,
    }
}
