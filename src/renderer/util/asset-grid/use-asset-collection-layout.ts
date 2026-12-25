/**
 * 资产集合的布局几何与滚动桥接。
 *
 * 统一计算矩阵 / 瀑布流 / 列表三种布局的虚拟窗口、可见瓦片、缩略图档位基准宽度，
 * 并把滚动事件桥接到 useAssetScroll 的加载更多与落位回调。
 */
import { computed, ref, watch } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../asset-layout'
import { useAssetScroll } from './use-asset-scroll'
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
    /** 瀑布流窗口前已跳过的高度。 */
    const masonryTopOffset = computed(() => {
        const average = masonryBase.value.averageHeight
        if (average <= 0) {
            return 0
        }
        return Math.round((startIndex.value * average) / Math.max(1, masonryMetrics.value.columns))
    })
    /** 含窗口偏移的瀑布流几何；由 base 几何平移而来，避免每帧整轮重算。 */
    const masonryGeometry = computed(() =>
        shiftMasonryGeometry(masonryBase.value, masonryTopOffset.value),
    )
    /** 窗口顶部在画布上的像素位置。 */
    const windowTop = computed(() => {
        if (layout() === 'masonry') {
            return masonryTopOffset.value
        }
        if (layout() === 'grid') {
            return (
                gutter.value +
                Math.floor(startIndex.value / columns.value) * matrixMetrics.value.stride
            )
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

    const { onScroll, scrolling, beyondLoaded, resizing } = useAssetScroll({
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
            if (layout() === 'masonry') {
                const average = masonryBase.value.averageHeight
                if (average <= 0) {
                    return null
                }
                const index = Math.round((offsetTop * masonryMetrics.value.columns) / average)
                return Math.min(totalCount.value - 1, Math.max(0, index))
            }
            if (layout() === 'grid') {
                const row = Math.max(
                    0,
                    Math.floor((offsetTop - gutter.value) / matrixMetrics.value.stride),
                )
                return Math.min(totalCount.value - 1, row * columns.value)
            }
            return Math.min(
                totalCount.value - 1,
                Math.max(0, Math.floor(offsetTop / listRowHeight)),
            )
        },
        onSeek: (index) => options.onSeek(index),
    })

    /** 提前一屏预取下一页，避免缩放/快速滚动到列表尾部时空白等待。 */
    let lastPrefetchAt = 0
    watch([scrollTop, () => items().length], () => {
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
        const remaining = windowBottom.value - (scrollTop.value + viewportHeight.value)
        if (remaining > viewportHeight.value * 1.5 || Date.now() - lastPrefetchAt < 400) {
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
