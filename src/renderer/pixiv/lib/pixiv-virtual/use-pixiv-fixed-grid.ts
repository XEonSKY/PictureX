import { computed, onBeforeUnmount, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import {
    resolvePixivFixedGridColumns,
    resolvePixivFixedGridSeekTarget,
    resolvePixivPagedGridWindow,
    type PixivFixedGridMetrics,
    type PixivPagedGridWindow,
} from './grid-window'

/** 固定行高网格虚拟窗口的输入。 */
export interface UsePixivFixedGridOptions {
    /** 滚动容器，用于读取 scrollTop、可视区高度并监听尺寸变化 */
    readonly scrollElement: Ref<HTMLElement | null>
    /** 网格根节点，用于测量可用宽度与相对滚动容器的顶部偏移 */
    readonly gridElement: Ref<HTMLElement | null>
    /** 当前已加载条目数 */
    readonly count: () => number
    /** 完整列表总数；省略时按已加载条数计算 */
    readonly total?: () => number
    /** 已加载窗口在完整列表中的起点；省略时为 0 */
    readonly startIndex?: () => number
    /**
     * 固定列数；省略时按最小列宽与容器宽度推算。
     *
     * 行式列表（关注/粉丝/历史）传 1，保持单列且不再随宽度变化。
     */
    readonly fixedColumns?: () => number
    /** 网格几何参数（最小列宽、行高、间距与 overscan） */
    readonly metrics: PixivFixedGridMetrics
    /**
     * 可见区滚出已加载窗口时的回调。
     *
     * targetIndex 是建议的新窗口起点；adjacent 为 true 表示目标紧贴窗口末尾，
     * 页面可以继续用游标追加，否则应按 offset 拉取目标页并替换窗口。
     */
    readonly onWindowRequest?: (targetIndex: number, adjacent: boolean) => void
}

/** 固定行高网格虚拟窗口的状态。 */
export interface PixivFixedGridState {
    /** 滚动容器当前滚动偏移 */
    readonly scrollTop: Ref<number>
    /** 滚动容器可视区高度 */
    readonly viewportHeight: Ref<number>
    /** 网格实际可用宽度 */
    readonly gridWidth: Ref<number>
    /** 当前列数 */
    readonly columns: ComputedRef<number>
    /** 已加载窗口的行区间、可见条目区间与占位高度 */
    readonly range: ComputedRef<PixivPagedGridWindow>
    /** 内层网格的内联样式：列数、行高与间距 */
    readonly gridStyle: ComputedRef<Record<string, string>>
    /** 外层占位容器的内联样式：上下占位内边距 */
    readonly windowStyle: ComputedRef<Record<string, string>>
    /** 滚动事件入口，按动画帧节流 */
    readonly onScroll: () => void
    /** 立即重新测量滚动容器与网格，尺寸变化后可主动调用 */
    readonly measure: () => void
    /** 立即检查可见区是否越过已加载窗口，必要时触发窗口请求 */
    readonly checkWindow: () => void
}

/**
 * 驱动固定行高网格的虚拟滚动。
 *
 * 滚动事件合并到动画帧再更新窗口，绝不回写 scrollTop；列数由网格实际宽度与
 * CSS 同一套 minmax 公式得出，完整高度按 max(count, total) 展开，已加载窗口
 * 之外的未加载行用外层容器的上下内边距占位。可见区离开已加载窗口时通过
 * onWindowRequest 通知页面按 offset 替换窗口或按游标追加。
 *
 * @param options 滚动容器、网格节点、条目总数与几何参数
 * @returns 滚动状态、可见窗口、内联样式与窗口检查方法
 */
export function usePixivFixedGrid(options: UsePixivFixedGridOptions): PixivFixedGridState {
    /** 滚动容器当前滚动偏移。 */
    const scrollTop = ref(0)
    /** 滚动容器可视区高度。 */
    const viewportHeight = ref(0)
    /** 网格实际可用宽度。 */
    const gridWidth = ref(0)
    /** 网格顶部相对滚动容器内容顶部的距离。 */
    const gridTop = ref(0)
    /** 待执行的滚动帧。 */
    let scrollFrame: number | null = null
    /** 待执行的测量帧。 */
    let measureFrame: number | null = null
    /** 尺寸观察器。 */
    let observer: ResizeObserver | null = null

    /** 已加载窗口起点。 */
    const windowStart = computed<number>(() => Math.max(0, Math.floor(options.startIndex?.() ?? 0)))

    /** 完整列表总数：至少覆盖已加载条数。 */
    const totalCount = computed<number>(() =>
        Math.max(options.count(), Math.max(0, Math.floor(options.total?.() ?? 0))),
    )

    /** 当前列数：固定列数优先，否则与 CSS auto-fill 的 minmax 语义一致。 */
    const columns = computed<number>(() => {
        const fixed = options.fixedColumns?.() ?? null
        if (typeof fixed === 'number' && Number.isFinite(fixed) && fixed >= 1) {
            return Math.floor(fixed)
        }
        return resolvePixivFixedGridColumns(gridWidth.value, options.metrics)
    })

    /** 分页窗口：已加载条目按 startIndex 落在完整列表中。 */
    const range = computed<PixivPagedGridWindow>(() =>
        resolvePixivPagedGridWindow({
            scrollTop: Math.max(0, scrollTop.value - gridTop.value),
            viewportHeight: viewportHeight.value,
            count: options.count(),
            total: totalCount.value,
            startIndex: windowStart.value,
            columns: columns.value,
            rowHeight: options.metrics.rowHeight,
            gap: options.metrics.gap,
            overscanRows: options.metrics.overscanRows,
        }),
    )

    /** 内层网格样式：用计算出的列数与固定行高替代 CSS auto-fill。 */
    const gridStyle = computed<Record<string, string>>(() => ({
        gridTemplateColumns: `repeat(${String(columns.value)}, minmax(0, 1fr))`,
        columnGap: `${String(options.metrics.gap)}px`,
        rowGap: `${String(options.metrics.gap)}px`,
        gridAutoRows: `${String(options.metrics.rowHeight)}px`,
    }))

    /** 外层占位样式：屏外行用上下内边距替代，保持完整滚动高度。 */
    const windowStyle = computed<Record<string, string>>(() => ({
        paddingTop: `${String(range.value.paddingTop)}px`,
        paddingBottom: `${String(range.value.paddingBottom)}px`,
    }))

    /**
     * 读取滚动位置，必要时补齐视口高度。
     *
     * 滚动帧内只读 scrollTop，避免逐帧读取布局。
     *
     * @returns 无
     */
    function readScroll(): void {
        const scroller = options.scrollElement.value
        if (!scroller) {
            return
        }
        scrollTop.value = scroller.scrollTop
        if (viewportHeight.value === 0) {
            viewportHeight.value = scroller.clientHeight
        }
    }

    /**
     * 测量滚动容器、网格宽度与网格相对滚动容器的顶部偏移。
     *
     * 网格尚未挂载（首屏加载中或空列表）时按滚动容器的内边距反推可用宽度。
     *
     * @returns 无
     */
    function measure(): void {
        const scroller = options.scrollElement.value
        if (scroller) {
            scrollTop.value = scroller.scrollTop
            viewportHeight.value = scroller.clientHeight
        }
        const grid = options.gridElement.value
        if (grid) {
            gridWidth.value = grid.clientWidth
            if (scroller) {
                const scrollerRect = scroller.getBoundingClientRect()
                const gridRect = grid.getBoundingClientRect()
                // 窗口容器自身的上下内边距是未加载行的占位，不属于网格在列表中的位置；
                // 扣掉它，窗口内的滚动偏移才能与完整列表下标（visibleStartIndex）对齐。
                const padTop = Number.parseFloat(getComputedStyle(grid).paddingTop) || 0
                gridTop.value = Math.max(
                    0,
                    gridRect.top - scrollerRect.top + scroller.scrollTop - padTop,
                )
            }
            return
        }
        if (!scroller) {
            return
        }
        const style = getComputedStyle(scroller)
        const padLeft = Number.parseFloat(style.paddingLeft) || 0
        const padRight = Number.parseFloat(style.paddingRight) || 0
        gridWidth.value = Math.max(0, scroller.clientWidth - padLeft - padRight)
    }

    /**
     * 把测量合并到下一帧，避免 ResizeObserver 连续触发时反复读取布局。
     *
     * @returns 无
     */
    function scheduleMeasure(): void {
        if (measureFrame !== null) {
            return
        }
        measureFrame = requestAnimationFrame(() => {
            measureFrame = null
            measure()
        })
    }

    /**
     * 可见区越过已加载窗口时通知页面换页。
     *
     * @returns 无
     */
    function checkWindow(): void {
        const handler = options.onWindowRequest
        if (!handler) {
            return
        }
        const target = resolvePixivFixedGridSeekTarget({
            visibleStartIndex: range.value.visibleStartIndex,
            visibleEndIndex: range.value.visibleEndIndex,
            startIndex: windowStart.value,
            count: options.count(),
            total: totalCount.value,
        })
        if (target !== null) {
            handler(target.targetIndex, target.adjacent)
        }
    }

    /**
     * 滚动事件入口：同一帧内的多次滚动只处理一次。
     *
     * @returns 无
     */
    function onScroll(): void {
        if (scrollFrame !== null) {
            return
        }
        scrollFrame = requestAnimationFrame(() => {
            scrollFrame = null
            readScroll()
        })
    }

    /**
     * 重建尺寸观察器：同时监听滚动容器（视口高度）与网格（列数与顶部偏移）。
     *
     * @returns 无
     */
    function connectObserver(): void {
        observer?.disconnect()
        observer = null
        if (typeof ResizeObserver !== 'function') {
            return
        }
        observer = new ResizeObserver(() => scheduleMeasure())
        const scroller = options.scrollElement.value
        if (scroller) {
            observer.observe(scroller)
        }
        const grid = options.gridElement.value
        if (grid) {
            observer.observe(grid)
        }
    }

    watch(range, checkWindow, { flush: 'post' })

    watch(
        [options.scrollElement, options.gridElement],
        () => {
            measure()
            connectObserver()
        },
        { flush: 'post' },
    )

    onMounted(() => {
        measure()
        connectObserver()
    })

    onBeforeUnmount(() => {
        observer?.disconnect()
        observer = null
        if (scrollFrame !== null) {
            cancelAnimationFrame(scrollFrame)
            scrollFrame = null
        }
        if (measureFrame !== null) {
            cancelAnimationFrame(measureFrame)
            measureFrame = null
        }
    })

    return {
        scrollTop,
        viewportHeight,
        gridWidth,
        columns,
        range,
        gridStyle,
        windowStyle,
        onScroll,
        measure,
        checkWindow,
    }
}
