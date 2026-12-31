/**
 * 资产集合的空白区拖拽框选。
 *
 * 记录视口坐标与画布锚点，指针越过阈值后激活框选并靠近上下边缘自动滚动；
 * 命中测试使用已加载瓦片的完整几何，默认替换选择、Ctrl/Cmd 追加。
 */
import { computed, reactive, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { marqueeHitIndices, normalizeMarquee, type MarqueeRect, type MarqueeTile } from './marquee'

/** 框选组合式输入。 */
export interface AssetMarqueeOptions {
    /** 滚动容器。 */
    readonly scroller: Ref<HTMLElement | null>
    /** 当前资产列表。 */
    readonly items: () => AssetSummary[]
    /** 是否启用内置选择。 */
    readonly selectionEnabled: () => boolean
    /** 已加载瓦片的完整几何。 */
    readonly loadedTiles: () => MarqueeTile[]
    /** 当前选中集合。 */
    readonly selected: () => ReadonlySet<string>
    /** 替换选中集合。 */
    readonly setSelection: (ids: string[]) => void
    /** 触屏选择模式开关（按下空白区即退出）。 */
    readonly touchSelectMode: Ref<boolean>
    /** 指针移动时通知长按检测（用于移动超过阈值取消长按）。 */
    readonly onPointerMoveCheck: (clientX: number, clientY: number) => void
    /** 指针抬起时通知长按检测。 */
    readonly onPointerUpCheck: () => void
}

/** 框选组合式输出。 */
export function useAssetMarquee(options: AssetMarqueeOptions) {
    const { scroller, loadedTiles, setSelection, touchSelectMode } = options

    /** 框选状态。 */
    const marquee = reactive({
        /** 是否正在框选 */
        active: false,
        /** 起点（视口坐标） */
        startX: 0,
        startY: 0,
        /** 终点（视口坐标） */
        endX: 0,
        endY: 0,
        /** 起点在画布坐标系中的位置（自动滚动时保持锚定） */
        startCanvasX: 0,
        startCanvasY: 0,
    })
    /** 框选是否已越过点击阈值。 */
    let marqueeArmed = false
    let marqueePointerId: number | null = null
    let marqueeFrame: number | null = null
    let marqueeLastClient = { x: 0, y: 0 }
    /** 框选是否追加。 */
    let marqueeAdditive = false
    /** pointerdown 时缓存的滚动容器矩形：pointermove 与自动滚动帧不再强制同步布局。 */
    let cachedScrollerRect: DOMRect | null = null

    /** 框选覆盖层样式。 */
    const marqueeStyle = computed<Record<string, string>>(() => {
        if (!marquee.active) {
            return {} as Record<string, string>
        }
        const left = Math.min(marquee.startX, marquee.endX)
        const top = Math.min(marquee.startY, marquee.endY)
        return {
            left: String(left) + 'px',
            top: String(top) + 'px',
            width: String(Math.abs(marquee.endX - marquee.startX)) + 'px',
            height: String(Math.abs(marquee.endY - marquee.startY)) + 'px',
        }
    })

    /**
     * 把视口坐标换算到画布坐标。
     *
     * @param clientX 视口横坐标
     * @param clientY 视口纵坐标
     * @returns 画布坐标；滚动容器不可用时为 null
     */
    function toCanvasPoint(clientX: number, clientY: number): { x: number; y: number } | null {
        const element = scroller.value
        if (!element) {
            return null
        }
        const rect = cachedScrollerRect ?? element.getBoundingClientRect()
        return {
            x: clientX - rect.left + element.scrollLeft,
            y: clientY - rect.top + element.scrollTop,
        }
    }

    /** 应用框选结果：默认替换选择，Ctrl/Cmd 时追加。 */
    function applyMarquee(): void {
        const start = toCanvasPoint(marquee.startX, marquee.startY)
        const end = toCanvasPoint(marquee.endX, marquee.endY)
        if (!start || !end) {
            return
        }
        const rect: MarqueeRect = normalizeMarquee(
            marquee.startCanvasX,
            marquee.startCanvasY,
            end.x,
            end.y,
        )
        const hits = marqueeHitIndices(loadedTiles(), rect)
        const base = marqueeAdditive ? new Set(options.selected()) : new Set<string>()
        for (const index of hits) {
            const item = options.items()[index]
            if (item) {
                base.add(item.id)
            }
        }
        setSelection([...base])
    }

    /**
     * 滚动容器指针按下：空白区域准备框选。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onScrollerPointerDown(event: PointerEvent): void {
        if (!options.selectionEnabled()) {
            return
        }
        touchSelectMode.value = false
        if (event.pointerType !== 'mouse' || event.button !== 0) {
            return
        }
        const target = event.target
        if (
            !(target instanceof HTMLElement) ||
            target.closest('.asset-tile') ||
            target.closest('.px-scrollbar-bar')
        ) {
            return
        }
        marqueeArmed = true
        marqueePointerId = event.pointerId
        cachedScrollerRect = scroller.value?.getBoundingClientRect() ?? null
        marquee.startX = event.clientX
        marquee.startY = event.clientY
        marquee.endX = event.clientX
        marquee.endY = event.clientY
        marqueeLastClient = { x: event.clientX, y: event.clientY }
        marqueeAdditive = event.ctrlKey || event.metaKey
        scroller.value?.setPointerCapture(event.pointerId)
    }

    /**
     * 框选指针移动：越过阈值后激活并自动滚动。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onScrollerPointerMove(event: PointerEvent): void {
        options.onPointerMoveCheck(event.clientX, event.clientY)
        if (marqueePointerId !== event.pointerId || !marqueeArmed) {
            return
        }
        marqueeLastClient = { x: event.clientX, y: event.clientY }
        if (!marquee.active) {
            const moved =
                Math.abs(event.clientX - marquee.startX) > 4 ||
                Math.abs(event.clientY - marquee.startY) > 4
            if (!moved) {
                return
            }
            const startCanvas = toCanvasPoint(marquee.startX, marquee.startY)
            marquee.startCanvasX = startCanvas?.x ?? 0
            marquee.startCanvasY = startCanvas?.y ?? 0
            marquee.active = true
            startMarqueeScroll()
        }
        marquee.endX = event.clientX
        marquee.endY = event.clientY
    }

    /**
     * 框选指针抬起：应用命中并清理状态。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onScrollerPointerUp(event: PointerEvent): void {
        options.onPointerUpCheck()
        if (marqueePointerId !== event.pointerId) {
            return
        }
        marqueePointerId = null
        marqueeArmed = false
        if (marquee.active) {
            marquee.endX = event.clientX
            marquee.endY = event.clientY
            applyMarquee()
        } else if (!marqueeAdditive) {
            setSelection([])
        }
        stopMarqueeScroll()
        marquee.active = false
        cachedScrollerRect = null
        scroller.value?.releasePointerCapture?.(event.pointerId)
    }

    /** 框选期间靠近上下边缘时自动滚动。 */
    function startMarqueeScroll(): void {
        if (marqueeFrame !== null) {
            return
        }
        const step = (): void => {
            marqueeFrame = null
            if (!marquee.active) {
                return
            }
            const element = scroller.value
            if (!element) {
                return
            }
            const rect = cachedScrollerRect ?? element.getBoundingClientRect()
            const edge = 42
            const delta =
                marqueeLastClient.y < rect.top + edge
                    ? -14
                    : marqueeLastClient.y > rect.bottom - edge
                      ? 14
                      : 0
            if (delta !== 0) {
                element.scrollTop += delta
            }
            marqueeFrame = requestAnimationFrame(step)
        }
        marqueeFrame = requestAnimationFrame(step)
    }

    /** 停止框选自动滚动。 */
    function stopMarqueeScroll(): void {
        if (marqueeFrame !== null) {
            cancelAnimationFrame(marqueeFrame)
            marqueeFrame = null
        }
    }

    return {
        marquee,
        marqueeStyle,
        onScrollerPointerDown,
        onScrollerPointerMove,
        onScrollerPointerUp,
        stopMarqueeScroll,
    }
}
