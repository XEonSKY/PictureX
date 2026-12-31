/**
 * 资产集合的布局几何与滚动桥接。
 *
 * 统一计算矩阵 / 瀑布流 / 列表三种布局的虚拟窗口、可见瓦片、缩略图档位基准宽度，
 * 并把滚动事件桥接到 useAssetScroll 的加载更多与落位回调。
 */
import { computed, ref, watch } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../asset-layout'
import { useAssetScroll, type AssetResizeAnchor } from './use-asset-scroll'
import { useGridZoom } from './use-grid-zoom'
import { resolveCustomListColumns, resolveListColumns, type AssetListColumn } from './list-columns'
import { listContentHeight, listRowHeight, listRowY, listVisibleRange } from './list-geometry'
import {
    buildMasonryGeometry,
    masonryContentHeight,
    masonryVisibleTiles,
    resolveMasonryMetrics,
    shiftMasonryGeometry,
} from './masonry-geometry'
import {
    matrixContentHeight,
    matrixTiles,
    matrixVisibleRange,
    resolveMatrixMetrics,
} from './matrix-geometry'
import type { MarqueeTile } from './marquee'
import type { PositionedAsset } from './types'

/** 布局组合式输入。 */
export interface AssetCollectionLayoutOptions {
    /** 已加载的资产。 */
    readonly items: () => AssetSummary[]
    /** 当前布局。 */
    readonly layout: () => AssetLayout
    /** 是否回收站。 */
    readonly trash: () => boolean
    /** 是否还有下一页。 */
    readonly hasMore: () => boolean
    /** 是否正在加载下一页。 */
    readonly loadingMore: () => boolean
    /** 当前过滤条件下的总数。 */
    readonly total: () => number | undefined
    /** 当前窗口在完整列表中的起始下标。 */
    readonly startIndex: () => number
    /** 模块注入的列表列定义。 */
    readonly listColumns: () => AssetListColumn[] | undefined
    /** 是否启用内置选择。 */
    readonly selectionEnabled: () => boolean
    /** 请求加载下一页。 */
    readonly onLoadMore: () => void
    /** 滚动落位到指定原始下标。 */
    readonly onSeek: (index: number) => void
    /** 低资源模式：收窄预取提前量，减少后台请求。 */
    readonly lowResourceMode?: () => boolean
}

/** 常规模式提前加载下一页的视口余量（屏）。 */
const DEFAULT_PREFETCH_SCREENS = 2.5
/** 低资源模式提前加载的视口余量（屏）。 */
const LOW_RESOURCE_PREFETCH_SCREENS = 1.25

/**
 * 提前加载下一页的余量（按视口高度计）。
 *
 * @param lowResourceMode 是否低资源模式
 * @returns 视口高度的倍数
 */
export function prefetchMarginScreens(lowResourceMode: boolean): number {
    return lowResourceMode ? LOW_RESOURCE_PREFETCH_SCREENS : DEFAULT_PREFETCH_SCREENS
}

/** 创建资产集合布局组合式。 */
export function useAssetCollectionLayout(options: AssetCollectionLayoutOptions) {
    const { items, layout } = options
    /** 滚动容器。 */
    const scroller = ref<HTMLElement | null>(null)
    /** 视口宽度。 */
    const viewportWidth = ref(0)
    /** 视口高度。 */
    const viewportHeight = ref(0)
    /** 滚动偏移。 */
    const scrollTop = ref(0)
    /** 页面边距。 */
    const gutter = ref(16)
    /** 是否处于缩放过渡中：期间关闭进场动画并收窄 overscan。 */
    const zooming = ref(false)

    /** 窗口在完整列表中的起始下标。 */
    const startIndex = computed(() => Math.max(0, Math.floor(options.startIndex())))
    /** 总数：已加载数量与远端总数取大者。 */
    const totalCount = computed(() => {
        const total = options.total()
        if (total === undefined || !Number.isFinite(total)) {
            return startIndex.value + items().length
        }
        return Math.max(startIndex.value + items().length, Math.floor(total))
    })
    /** 当前布局的缩放：只用于矩阵。 */
    const zoom = useGridZoom()
    /** 瀑布流几何参数。 */
    const masonryMetrics = computed(() =>
        resolveMasonryMetrics({ viewportWidth: viewportWidth.value, gutter: gutter.value }),
    )
    /** 矩阵几何参数。 */
    const matrixMetrics = computed(() =>
        resolveMatrixMetrics({
            viewportWidth: viewportWidth.value,
            gutter: gutter.value,
            zoom: zoom.value,
        }),
    )
    /** 列表内容可用宽度：与画布几何共用同一份量化后的视口宽度。 */
    const availableWidth = computed(() => Math.max(0, viewportWidth.value - gutter.value * 2))
    /** 列表列模板：相册默认列或模块注入的列定义，表头与行共用同一份结果。 */
    const listLayout = computed(() => {
        const custom = options.listColumns()
        if (custom) {
            return resolveCustomListColumns(availableWidth.value, 12, custom, {
                selection: options.selectionEnabled(),
            })
        }
        const resolved = resolveListColumns(availableWidth.value, undefined, {
            trash: options.trash(),
        })
        if (options.selectionEnabled()) {
            return resolved
        }
        return resolveCustomListColumns(availableWidth.value, 12, resolved.columns, {
            selection: false,
        })
    })
    /** 当前布局的列数：键盘导航与滚动步进共用。 */
    const columns = computed(() => {
        if (layout() === 'list') {
            return 1
        }
        return layout() === 'masonry'
            ? Math.max(1, masonryMetrics.value.columns)
            : Math.max(1, matrixMetrics.value.columns)
    })
    /** 只从窗口顶部开始的瀑布流几何。 */
    const masonryBase = computed(() =>
        buildMasonryGeometry(items(), masonryMetrics.value, gutter.value),
    )
    /**
     * 瀑布流窗口顶部在画布上的像素位置。
     *
     * 跳转后把到达位置当作新的起点重新累计高度，而不是每次都按
     * 「距列表顶部的平均高度」估算：估算误差会让窗口与滚动位置对不上，
     * 触发持续 seek、加载中不消失和滚动条漂移。
     */
    const masonryWindowTop = ref(0)
    /** 上一次瀑布流窗口起点与布局状态，用于识别换页、追加与布局切换。 */
    let previousMasonryStart = startIndex.value
    let wasMasonry = layout() === 'masonry'
    /** 上一次窗口的首项与长度，用于识别向上续页（在现有窗口前拼接一页）。 */
    let previousFirstId: string | undefined = items()[0]?.id
    let previousLength = items().length
    /** 含窗口偏移的瀑布流几何；由 base 几何平移而来，避免每帧整轮重算。 */
    const masonryGeometry = computed(() =>
        shiftMasonryGeometry(masonryBase.value, masonryWindowTop.value),
    )
    /**
     * 以当前滚动位置为窗口起点的落位计算。
     *
     * 当窗口之后剩余高度不足一屏时，把窗口底部对齐视口底部，避免 contentHeight
     * 小于 scrollTop + 视口高度而被浏览器钳制滚动位置。
     *
     * @param top 到达位置的滚动偏移
     * @param start 新窗口起始下标
     * @returns 窗口顶部在画布上的像素位置
     */
    const anchorMasonryWindowTop = (top: number, start: number): number => {
        const base = masonryBase.value
        const remaining = Math.max(0, totalCount.value - (start + items().length))
        const estimated =
            base.loadedHeight +
            (remaining * base.averageHeight) / Math.max(1, masonryMetrics.value.columns)
        return estimated < viewportHeight.value
            ? Math.max(0, top + viewportHeight.value - estimated)
            : Math.max(0, top)
    }
    watch([startIndex, () => items().length, layout], ([nextStart]) => {
        const currentItems = items()
        const currentFirstId = currentItems[0]?.id
        const previousLengthSnapshot = previousLength
        const previousFirstIdSnapshot = previousFirstId
        previousLength = currentItems.length
        previousFirstId = currentFirstId
        if (layout() !== 'masonry') {
            wasMasonry = false
            previousMasonryStart = nextStart
            return
        }
        const top = Math.max(0, scroller.value?.scrollTop ?? scrollTop.value)
        if (!wasMasonry) {
            wasMasonry = true
            previousMasonryStart = nextStart
            masonryWindowTop.value = anchorMasonryWindowTop(top, nextStart)
            return
        }
        if (nextStart === previousMasonryStart) {
            return
        }
        const previousStart = previousMasonryStart
        previousMasonryStart = nextStart
        if (nextStart < previousStart && previousFirstIdSnapshot !== undefined) {
            // 向上续页会把上一页拼在当前 items 前面；旧窗口首项现在位于偏移 delta 处。
            // 按它在新区几何里的 y 反向平移窗口，保持旧内容在画布上的绝对位置与已解码瓦片不变，
            // 避免整窗替换导致的缩略图变白重载。
            const delta = previousStart - nextStart
            const isPrepend =
                currentItems.length > previousLengthSnapshot &&
                delta > 0 &&
                currentItems[delta]?.id === previousFirstIdSnapshot
            if (isPrepend) {
                const anchorY = masonryBase.value.tiles[delta]?.y ?? 0
                masonryWindowTop.value = Math.max(0, masonryWindowTop.value - anchorY)
                return
            }
        }
        if (nextStart === 0) {
            const nearWindow =
                Math.abs(top - masonryWindowTop.value) <= Math.max(1, viewportHeight.value) * 2
            if (nearWindow) {
                // 向上换到第一页时保持视口相对位置：把按底部对齐算出的页面内偏移
                // 映射到从 0 开始的真实列表顶部，避免第一页上方出现空白。
                const alignedTop = Math.max(
                    0,
                    top + viewportHeight.value - masonryBase.value.loadedHeight + gutter.value,
                )
                const relativeTop = Math.max(0, top - alignedTop)
                masonryWindowTop.value = 0
                scrollTop.value = relativeTop
                const element = scroller.value
                if (element && Math.abs(element.scrollTop - relativeTop) >= 1) {
                    element.scrollTop = relativeTop
                }
            } else {
                masonryWindowTop.value = 0
            }
            return
        }
        if (nextStart < previousStart) {
            const nearWindow =
                Math.abs(top - masonryWindowTop.value) <= Math.max(1, viewportHeight.value) * 2
            // 向上一页加载后宿主会替换窗口；以当前视口底部为基线把上一页底部对齐到
            // 视口底部，当前视口才能完整落在新窗口内，不会因底部高于视口又触发补偿
            // seek，把窗口顶部重新对齐到滚动位置而反复跳动。
            masonryWindowTop.value = nearWindow
                ? Math.max(
                      0,
                      top + viewportHeight.value - masonryBase.value.loadedHeight + gutter.value,
                  )
                : anchorMasonryWindowTop(top, nextStart)
            return
        }
        masonryWindowTop.value = anchorMasonryWindowTop(top, nextStart)
    })
    /** 窗口顶部在画布上的像素位置。 */
    const windowTop = computed(() => {
        if (layout() === 'masonry') {
            return masonryWindowTop.value
        }
        if (layout() === 'grid') {
            return Math.floor(startIndex.value / columns.value) * matrixMetrics.value.stride
        }
        return listRowY(startIndex.value)
    })
    /** 窗口底部在画布上的像素位置。 */
    const windowBottom = computed(() => {
        if (layout() === 'masonry') {
            return masonryGeometry.value.loadedHeight
        }
        if (layout() === 'grid') {
            return matrixContentHeight(
                matrixMetrics.value,
                startIndex.value + items().length,
                gutter.value,
            )
        }
        return listRowY(startIndex.value + items().length)
    })
    /** 完整画布高度。 */
    const contentHeight = computed(() => {
        if (layout() === 'masonry') {
            return masonryContentHeight({
                loadedHeight: masonryGeometry.value.loadedHeight,
                averageHeight: masonryGeometry.value.averageHeight,
                columns: masonryMetrics.value.columns,
                remaining: totalCount.value - (startIndex.value + items().length),
            })
        }
        if (layout() === 'grid') {
            return matrixContentHeight(matrixMetrics.value, totalCount.value, gutter.value)
        }
        return listContentHeight(totalCount.value, gutter.value)
    })

    /**
     * 在视口宽度变化前，按当前几何记录视口顶部的锚点资产。
     *
     * 尺寸变化会改变列数、瓦片宽度与行距，同一个 scrollTop 在新几何下对应的是
     * 列表中的另一批资产；先记下「哪一件资产在视口顶部、被裁掉多少」，新几何
     * 算出它的新位置后再把滚动位置对回去，就能保持正在看的内容不动。
     *
     * @returns 锚点；列表布局或没有内容时返回 null
     */
    function captureResizeAnchor(): AssetResizeAnchor | null {
        const start = startIndex.value
        const itemCount = items().length
        const top = scrollTop.value
        if (itemCount === 0) {
            return null
        }
        // 视口已远离已加载窗口（正在跨区 seek）：尺寸变化不抢锚点，交给常规 seek 逻辑落位。
        const viewport = viewportHeight.value
        if (top + viewport < windowTop.value - viewport || top > windowBottom.value + viewport) {
            return null
        }
        if (layout() === 'grid') {
            const { columns, stride } = matrixMetrics.value
            const row = Math.max(0, Math.floor(top / Math.max(1, stride)))
            const wanted = row * columns
            // scrollTop 落在窗口上方时把锚点收进已加载窗口，避免引用未加载的下标。
            const relative = Math.min(itemCount - 1, Math.max(0, wanted - start))
            const absolute = start + relative
            const tileTop = Math.floor(absolute / columns) * stride
            return { layout: 'grid', index: absolute, offset: top - tileTop, startIndex: start }
        }
        if (layout() === 'masonry') {
            const ordered = masonryGeometry.value.orderedTiles
            if (ordered.length === 0) {
                return null
            }
            // 二分找第一张底边越过视口顶部的瓦片，即当前视口顶部所在的那一张。
            let low = 0
            let high = ordered.length
            while (low < high) {
                const middle = (low + high) >> 1
                const tile = ordered[middle]
                if (tile && tile.y + tile.height <= top) {
                    low = middle + 1
                } else {
                    high = middle
                }
            }
            const anchor = ordered[Math.min(low, ordered.length - 1)]
            if (!anchor) {
                return null
            }
            return {
                layout: 'masonry',
                index: start + anchor.index,
                offset: top - anchor.y,
                startIndex: start,
            }
        }
        return null
    }

    /**
     * 按新几何把锚点资产放回视口顶部，并同步 scrollTop 状态。
     *
     * @param anchor 视口宽度变化前捕获的锚点
     * @returns 无
     */
    function restoreResizeAnchor(anchor: AssetResizeAnchor): void {
        // 尺寸变化途中窗口被 seek 替换或切换了布局：旧锚点已无意义，交给常规滚动逻辑处理。
        if (layout() !== anchor.layout || startIndex.value !== anchor.startIndex) {
            return
        }
        const relative = anchor.index - anchor.startIndex
        if (relative < 0 || relative >= items().length) {
            return
        }
        let tileTop: number
        if (layout() === 'grid') {
            tileTop =
                Math.floor(anchor.index / matrixMetrics.value.columns) * matrixMetrics.value.stride
        } else {
            const tile = masonryGeometry.value.tiles[relative]
            if (!tile || tile.index !== relative) {
                return
            }
            tileTop = tile.y
        }
        const maxScroll = Math.max(0, contentHeight.value - viewportHeight.value)
        const next = Math.max(0, Math.min(maxScroll, Math.round(tileTop + anchor.offset)))
        const element = scroller.value
        if (element && Math.abs(element.scrollTop - next) >= 1) {
            element.scrollTop = next
        }
        scrollTop.value = next
    }

    const { onScroll, scrolling, beyondLoaded, resizing, lastScrollEventAt } = useAssetScroll({
        scroller,
        viewportWidth,
        viewportHeight,
        scrollTop,
        gutter,
        items,
        layout,
        hasMore: options.hasMore,
        loadingMore: options.loadingMore,
        loadedHeight: () => windowBottom.value,
        onLoadMore: () => options.onLoadMore(),
        startIndex: () => startIndex.value,
        windowTop: () => windowTop.value,
        windowBottom: () => windowBottom.value,
        seekTarget: (offsetTop) => {
            if (totalCount.value <= 0) {
                return null
            }
            let index: number
            if (layout() === 'masonry') {
                const average = masonryBase.value.averageHeight
                if (average <= 0) {
                    return null
                }
                index = Math.round((offsetTop * masonryMetrics.value.columns) / average)
            } else if (layout() === 'grid') {
                const row = Math.max(0, Math.floor(offsetTop / matrixMetrics.value.stride))
                index = row * columns.value
            } else {
                index = Math.floor(offsetTop / listRowHeight)
            }
            index = Math.min(totalCount.value - 1, Math.max(0, index))
            // 高度估算可能让目标落回当前窗口内部，导致 seek 被忽略并在空白区打转；
            // 滚动在窗口上方/下方时强制把目标挪出当前窗口，确保切到相邻页。
            const loadedStart = startIndex.value
            const loadedEnd = loadedStart + Math.max(0, items().length - 1)
            if (offsetTop < windowTop.value && index >= loadedStart) {
                index = Math.max(0, loadedStart - 1)
            } else if (offsetTop > windowBottom.value && index <= loadedEnd) {
                index = Math.min(totalCount.value - 1, loadedEnd + 1)
            }
            return index
        },
        onSeek: (index) => options.onSeek(index),
        captureResizeAnchor,
        restoreResizeAnchor,
    })

    /** 提前一屏预取下一页，避免缩放/快速滚动到列表尾部时空白等待。 */
    let lastPrefetchAt = 0
    let lastObservedScrollTop = scrollTop.value
    watch([scrollTop, () => items().length], ([top]) => {
        const movedUp = top < lastObservedScrollTop
        lastObservedScrollTop = top
        if (!options.hasMore() || options.loadingMore() || viewportHeight.value <= 0) {
            return
        }
        const viewport = viewportHeight.value
        // 视口远离已加载窗口（拖动滚动条跨区跳转）：不在这里追加下一页，
        // 交给 useAssetScroll 的 seek 一次取回目标页，否则会逐页补到目标位置。
        if (
            scrollTop.value + viewport < windowTop.value - viewport ||
            scrollTop.value > windowBottom.value + viewport
        ) {
            return
        }
        const now = Date.now()
        if (now - lastPrefetchAt < 180) {
            return
        }
        // 视口接近已加载窗口顶部且前面还有内容：提前一屏多加载上一页，避免向上滚动出现空白。
        const topDistance = scrollTop.value - windowTop.value
        // 只认真实的用户向上滚动：seek、尺寸锚定会直接改写 scrollTop，不能误判为向上滚动
        // 而在窗口顶部反复换页，否则同一批资产会在相邻两页之间来回跳动。
        if (
            movedUp &&
            Date.now() - lastScrollEventAt() < 200 &&
            topDistance < viewport * 1.5 &&
            startIndex.value > 0 &&
            !options.loadingMore()
        ) {
            lastPrefetchAt = now
            options.onSeek(Math.max(0, startIndex.value - 1))
            return
        }
        const remaining = windowBottom.value - (scrollTop.value + viewportHeight.value)
        if (
            remaining >
            viewportHeight.value * prefetchMarginScreens(options.lowResourceMode?.() === true)
        ) {
            return
        }
        lastPrefetchAt = Date.now()
        options.onLoadMore()
    })

    /** 上下缓冲：拖动窗口时归零。 */
    const overscan = computed(() => {
        if (resizing.value || zooming.value) {
            return 0
        }
        if (layout() === 'masonry') {
            return Math.max(240, Math.min(640, Math.round(masonryMetrics.value.columnWidth)))
        }
        if (layout() === 'grid') {
            const rows = zoom.value <= 1.25 ? 1 : 2
            return Math.max(80, Math.min(640, Math.round(matrixMetrics.value.stride * rows)))
        }
        return 192
    })

    /** 当前可见瓦片：三种布局统一输出画布坐标。 */
    const visibleTiles = computed<PositionedAsset[]>(() => {
        if (layout() === 'masonry') {
            return masonryVisibleTiles(
                masonryGeometry.value.orderedTiles,
                scrollTop.value,
                viewportHeight.value,
                overscan.value,
                true,
            )
        }
        if (layout() === 'grid') {
            const range = matrixVisibleRange({
                metrics: matrixMetrics.value,
                scrollTop: scrollTop.value,
                viewportHeight: viewportHeight.value,
                overscan: overscan.value,
                count: totalCount.value,
            })
            return matrixTiles({
                items: items(),
                metrics: matrixMetrics.value,
                gutter: gutter.value,
                startRow: range.startRow,
                endRow: range.endRow,
                offset: startIndex.value,
            })
        }
        const range = listVisibleRange({
            scrollTop: scrollTop.value,
            viewportHeight: viewportHeight.value,
            overscan: overscan.value,
            count: totalCount.value,
        })
        const start = Math.max(range.start, startIndex.value)
        const end = Math.min(range.end, startIndex.value + items().length)
        const rows: PositionedAsset[] = []
        for (let absolute = start; absolute < end; absolute += 1) {
            const index = absolute - startIndex.value
            const item = items()[index]
            if (!item) {
                continue
            }
            rows.push({
                item,
                index,
                x: gutter.value,
                y: listRowY(absolute),
                width: Math.max(0, viewportWidth.value - gutter.value * 2),
                height: listRowHeight,
            })
        }
        return rows
    })

    /** 已加载瓦片的完整几何：框选命中用，不含未加载的虚拟区域。 */
    const loadedTiles = computed<MarqueeTile[]>(() => {
        if (layout() === 'masonry') {
            return masonryGeometry.value.tiles.map((tile) => ({
                index: tile.index,
                left: tile.x,
                top: tile.y,
                right: tile.x + tile.width,
                bottom: tile.y + tile.height,
            }))
        }
        if (layout() === 'grid') {
            return matrixTiles({
                items: items(),
                metrics: matrixMetrics.value,
                gutter: gutter.value,
                // 与 visibleTiles 同口径：偏移到窗口起始行/下标，否则跳页后框选命中错位（UI-10）。
                startRow: Math.floor(startIndex.value / columns.value),
                endRow: Math.ceil((startIndex.value + items().length) / columns.value),
                offset: startIndex.value,
            }).map((tile) => ({
                index: tile.index,
                left: tile.x,
                top: tile.y,
                right: tile.x + tile.width,
                bottom: tile.y + tile.height,
            }))
        }
        return items().map((_, index) => {
            const absolute = startIndex.value + index
            return {
                index,
                left: gutter.value,
                top: listRowY(absolute),
                right: viewportWidth.value - gutter.value,
                bottom: listRowY(absolute) + listRowHeight,
            }
        })
    })

    /** 档位基准宽度：尺寸停手后才提交，滚动中不换档。 */
    const tierWidth = ref(0)
    let tierTimer: number | null = null
    /** 当前布局的显示宽度。 */
    const displayWidth = computed(() => {
        if (layout() === 'masonry') {
            return masonryMetrics.value.columnWidth
        }
        if (layout() === 'grid') {
            return matrixMetrics.value.tile
        }
        return 40
    })
    /** 在尺寸稳定后统一提交当前显示宽度对应的缩略图档位。 */
    function scheduleTierCommit(): void {
        if (tierTimer !== null) {
            window.clearTimeout(tierTimer)
        }
        tierTimer = window.setTimeout(() => {
            tierTimer = null
            if (resizing.value) {
                return
            }
            tierWidth.value = displayWidth.value
        }, 120)
    }
    watch(
        displayWidth,
        (width) => {
            if (tierTimer !== null) {
                window.clearTimeout(tierTimer)
                tierTimer = null
            }
            if (resizing.value) {
                return
            }
            tierTimer = window.setTimeout(() => {
                tierTimer = null
                tierWidth.value = width
            }, 120)
        },
        { immediate: true },
    )
    // 拖拽/最大化结束不会再次改变 displayWidth，必须在这里补提交，否则档位会停留在旧宽度。
    watch(resizing, (isResizing) => {
        if (isResizing) {
            return
        }
        scheduleTierCommit()
    })
    /** 小尺寸矩阵：隐藏悬停详情与操作，减少 DOM 与合成层。 */
    const compactTiles = computed<boolean>(() => layout() === 'grid' && zoom.value <= 1.25)
    /** 行距：键盘翻页用。 */
    const rowStride = computed(() => {
        if (layout() === 'masonry') {
            return Math.max(1, masonryMetrics.value.columnWidth)
        }
        if (layout() === 'grid') {
            return Math.max(1, matrixMetrics.value.stride)
        }
        return listRowHeight
    })
    /** 画布内联样式。 */
    const canvasStyle = computed<Record<string, string>>(() => {
        const style: Record<string, string> = { height: String(contentHeight.value) + 'px' }
        if (layout() === 'grid') {
            style['--tile-radius'] = 'var(--px-radius-4)'
        }
        return style
    })

    /** 组件卸载时清理档位定时器。 */
    function disposeLayout(): void {
        if (tierTimer !== null) {
            window.clearTimeout(tierTimer)
            tierTimer = null
        }
    }

    return {
        scroller,
        viewportWidth,
        viewportHeight,
        scrollTop,
        gutter,
        zooming,
        startIndex,
        totalCount,
        zoom,
        masonryMetrics,
        matrixMetrics,
        availableWidth,
        listLayout,
        columns,
        masonryBase,
        masonryGeometry,
        windowTop,
        windowBottom,
        contentHeight,
        onScroll,
        scrolling,
        beyondLoaded,
        resizing,
        overscan,
        visibleTiles,
        loadedTiles,
        tierWidth,
        displayWidth,
        compactTiles,
        rowStride,
        canvasStyle,
        disposeLayout,
    }
}
