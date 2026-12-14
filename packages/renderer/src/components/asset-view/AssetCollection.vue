<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import {
    attachOverlayScrollbar,
    PxIcon,
    PxIconButton,
    PxSpin,
    type OverlayScrollbar,
} from '@xeonsky/app-ui'
import type { AssetSummary } from '@picturex/contracts'
import type { AssetLayout } from '../../lib/asset-layout'
import { useAssetScroll } from '../../lib/asset-grid/use-asset-scroll'
import { useAssetSelection } from '../../lib/asset-grid/use-asset-selection'
import { useThumbLod } from '../../lib/asset-grid/use-thumb-lod'
import {
    useGridZoom,
    gridZoomMax,
    gridZoomMin,
    gridZoomPercent,
    snapGridZoom,
    stepGridZoom,
} from '../../lib/asset-grid/use-grid-zoom'
import {
    resolveCustomListColumns,
    resolveListColumns,
    type AssetListColumn,
} from '../../lib/asset-grid/list-columns'
import {
    listContentHeight,
    listRowHeight,
    listRowY,
    listVisibleRange,
} from '../../lib/asset-grid/list-geometry'
import {
    buildMasonryGeometry,
    masonryContentHeight,
    masonryVisibleTiles,
    resolveMasonryMetrics,
} from '../../lib/asset-grid/masonry-geometry'
import {
    matrixContentHeight,
    matrixTiles,
    matrixVisibleRange,
    resolveMatrixMetrics,
} from '../../lib/asset-grid/matrix-geometry'
import { nextExplorerIndex, type ExplorerNavigationKey } from '../../lib/asset-grid/explorer-keys'
import {
    marqueeHitIndices,
    normalizeMarquee,
    type MarqueeRect,
    type MarqueeTile,
} from '../../lib/asset-grid/marquee'
import type { PositionedAsset } from '../../lib/asset-grid/types'
import { extendSelectionRange } from '../../lib/selection-range'
import { usePreferences } from '../../lib/preferences'
import { useDevicePixelRatio } from '../../lib/thumbnail-lod'
import { t } from '../../lib/i18n'
import AssetTile from './AssetTile.vue'

/** 统一资产集合属性。 */
const props = withDefaults(
    defineProps<{
        /** 已加载的资产 */
        items: AssetSummary[]
        /** 当前布局 */
        layout: AssetLayout
        /** 是否回收站 */
        trash?: boolean
        /** 是否还有下一页 */
        hasMore?: boolean
        /** 是否正在加载下一页 */
        loadingMore?: boolean
        /** 当前过滤条件下的总数 */
        total?: number
        /** 缩略图版本号 */
        thumbRevision?: number
        /** 宿主相册 id */
        albumId?: string
        /** 受控选中集合（资产 ID） */
        selectedIds?: string[]
        /** 当前窗口在完整列表中的起始下标 */
        startIndex?: number
        /** 滚动宿主是否贴满整行（页面边距由内部几何处理） */
        bleed?: boolean
        /** 是否启用内置选择/框选/快捷键；插件自定义卡片时可关闭 */
        selectionEnabled?: boolean
        /** 列表布局是否渲染内置表头；插件自定义列表可关闭 */
        showHeader?: boolean
        /** 是否在内容两侧保留页面边距；插件内容已对齐页面时关闭 */
        inset?: boolean
        /** 列表列定义；省略时使用相册默认列 */
        listColumns?: AssetListColumn[]
    }>(),
    {
        trash: false,
        hasMore: false,
        loadingMore: false,
        total: undefined,
        thumbRevision: 0,
        albumId: '',
        selectedIds: undefined,
        startIndex: 0,
        bleed: false,
        selectionEnabled: true,
        showHeader: true,
        inset: true,
        listColumns: undefined,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    open: [index: number]
    favorite: [asset: AssetSummary]
    remove: [asset: AssetSummary]
    restore: [asset: AssetSummary]
    purge: [asset: AssetSummary]
    'selection-change': [ids: string[]]
    'context-menu': [payload: { asset: AssetSummary; x: number; y: number }]
    'load-more': []
    'thumbs-warmed': []
    seek: [index: number]
}>()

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

/** 受控选择与键盘焦点。 */
const { isSelected, selected, toggleSelect, selectAll, setSelection } = useAssetSelection({
    items: () => props.items,
    selectedIds: () => props.selectedIds,
    onSelectionChange: (ids) => emit('selection-change', ids),
})

/** 键盘焦点下标。 */
const focusIndex = ref(-1)
/** Shift 连选的锚点。 */
let anchorIndex = -1

/** 窗口在完整列表中的起始下标。 */
const startIndex = computed(() => Math.max(0, Math.floor(props.startIndex)))

/** 总数：已加载数量与远端总数取大者。 */
const totalCount = computed(() => {
    const total = props.total
    if (total === undefined || !Number.isFinite(total)) {
        return startIndex.value + props.items.length
    }
    return Math.max(startIndex.value + props.items.length, Math.floor(total))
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

/** 列表列模板：相册默认列或插件注入的列定义，表头与行共用同一份结果。 */
const listLayout = computed(() => {
    if (props.listColumns) {
        return resolveCustomListColumns(availableWidth.value, 12, props.listColumns, {
            selection: props.selectionEnabled,
        })
    }
    const layout = resolveListColumns(availableWidth.value, undefined, {
        trash: props.trash,
    })
    if (props.selectionEnabled) {
        return layout
    }
    return resolveCustomListColumns(availableWidth.value, 12, layout.columns, {
        selection: false,
    })
})

/**
 * 表头文案：回收站的拍摄时间列改读删除时间。
 *
 * @param column 列定义
 * @returns 表头文本；空列返回空串
 */
function headerLabel(column: AssetListColumn): string {
    if (props.trash && column.key === 'taken') {
        return t('list.header.deleted')
    }
    return column.labelKey ? t(column.labelKey) : ''
}

/** 当前布局的列数：键盘导航与滚动步进共用。 */
const columns = computed(() => {
    if (props.layout === 'list') {
        return 1
    }
    return props.layout === 'masonry'
        ? Math.max(1, masonryMetrics.value.columns)
        : Math.max(1, matrixMetrics.value.columns)
})

/** 瀑布流窗口前已跳过的高度。 */
const masonryTopOffset = computed(() => {
    const average = masonryBase.value.averageHeight
    if (average <= 0) {
        return 0
    }
    return Math.round((startIndex.value * average) / Math.max(1, masonryMetrics.value.columns))
})

/** 只从窗口顶部开始的瀑布流几何。 */
const masonryBase = computed(() =>
    buildMasonryGeometry(props.items, masonryMetrics.value, gutter.value),
)

/** 含窗口偏移的瀑布流几何。 */
const masonryGeometry = computed(() =>
    buildMasonryGeometry(props.items, masonryMetrics.value, gutter.value, masonryTopOffset.value),
)

/** 窗口顶部在画布上的像素位置。 */
const windowTop = computed(() => {
    if (props.layout === 'masonry') {
        return masonryTopOffset.value
    }
    if (props.layout === 'grid') {
        return (
            gutter.value + Math.floor(startIndex.value / columns.value) * matrixMetrics.value.stride
        )
    }
    return listRowY(startIndex.value)
})

/** 窗口底部在画布上的像素位置。 */
const windowBottom = computed(() => {
    if (props.layout === 'masonry') {
        return masonryGeometry.value.loadedHeight
    }
    if (props.layout === 'grid') {
        return matrixContentHeight(
            matrixMetrics.value,
            startIndex.value + props.items.length,
            gutter.value,
        )
    }
    return listRowY(startIndex.value + props.items.length)
})

/** 完整画布高度。 */
const contentHeight = computed(() => {
    if (props.layout === 'masonry') {
        return masonryContentHeight({
            loadedHeight: masonryGeometry.value.loadedHeight,
            averageHeight: masonryGeometry.value.averageHeight,
            columns: masonryMetrics.value.columns,
            remaining: totalCount.value - (startIndex.value + props.items.length),
        })
    }
    if (props.layout === 'grid') {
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
    items: () => props.items,
    layout: () => props.layout,
    hasMore: () => props.hasMore,
    loadingMore: () => props.loadingMore,
    loadedHeight: () => windowBottom.value,
    onLoadMore: () => emit('load-more'),
    startIndex: () => startIndex.value,
    windowTop: () => windowTop.value,
    windowBottom: () => windowBottom.value,
    seekTarget: (offsetTop) => {
        if (totalCount.value <= 0) {
            return null
        }
        if (props.layout === 'masonry') {
            const average = masonryBase.value.averageHeight
            if (average <= 0) {
                return null
            }
            const index = Math.round((offsetTop * masonryMetrics.value.columns) / average)
            return Math.min(totalCount.value - 1, Math.max(0, index))
        }
        if (props.layout === 'grid') {
            const row = Math.max(
                0,
                Math.floor((offsetTop - gutter.value) / matrixMetrics.value.stride),
            )
            return Math.min(totalCount.value - 1, row * columns.value)
        }
        return Math.min(totalCount.value - 1, Math.max(0, Math.floor(offsetTop / listRowHeight)))
    },
    onSeek: (index) => emit('seek', index),
})

/** 提前一屏预取下一页，避免缩放/快速滚动到列表尾部时空白等待。 */
let lastPrefetchAt = 0
watch([scrollTop, () => props.items.length], () => {
    if (!props.hasMore || props.loadingMore || viewportHeight.value <= 0) {
        return
    }
    const remaining = windowBottom.value - (scrollTop.value + viewportHeight.value)
    if (remaining > viewportHeight.value * 1.5 || Date.now() - lastPrefetchAt < 400) {
        return
    }
    lastPrefetchAt = Date.now()
    emit('load-more')
})

/** 上下缓冲：拖动窗口时归零。 */
const overscan = computed(() => {
    if (resizing.value || zooming.value) {
        return 0
    }
    if (props.layout === 'masonry') {
        return Math.max(240, Math.min(640, Math.round(masonryMetrics.value.columnWidth)))
    }
    if (props.layout === 'grid') {
        const rows = zoom.value <= 1.25 ? 1 : 2
        return Math.max(80, Math.min(640, Math.round(matrixMetrics.value.stride * rows)))
    }
    return 192
})

/** 当前可见瓦片：三种布局统一输出画布坐标。 */
const visibleTiles = computed<PositionedAsset[]>(() => {
    if (props.layout === 'masonry') {
        return masonryVisibleTiles(
            masonryGeometry.value.orderedTiles,
            scrollTop.value,
            viewportHeight.value,
            overscan.value,
            true,
        )
    }
    if (props.layout === 'grid') {
        const range = matrixVisibleRange({
            metrics: matrixMetrics.value,
            scrollTop: scrollTop.value,
            viewportHeight: viewportHeight.value,
            overscan: overscan.value,
            count: totalCount.value,
        })
        return matrixTiles({
            items: props.items,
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
    const end = Math.min(range.end, startIndex.value + props.items.length)
    const rows: PositionedAsset[] = []
    for (let absolute = start; absolute < end; absolute += 1) {
        const index = absolute - startIndex.value
        const item = props.items[index]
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
    if (props.layout === 'masonry') {
        return masonryGeometry.value.tiles.map((tile) => ({
            index: tile.index,
            left: tile.x,
            top: tile.y,
            right: tile.x + tile.width,
            bottom: tile.y + tile.height,
        }))
    }
    if (props.layout === 'grid') {
        const rows = Math.ceil(props.items.length / columns.value)
        return matrixTiles({
            items: props.items,
            metrics: matrixMetrics.value,
            gutter: gutter.value,
            startRow: 0,
            endRow: rows,
            offset: 0,
        }).map((tile) => ({
            index: tile.index,
            left: tile.x,
            top: tile.y,
            right: tile.x + tile.width,
            bottom: tile.y + tile.height,
        }))
    }
    return props.items.map((_, index) => ({
        index,
        left: gutter.value,
        top: listRowY(index),
        right: viewportWidth.value - gutter.value,
        bottom: listRowY(index) + listRowHeight,
    }))
})

/** 档位基准宽度：尺寸停手后才提交，滚动中不换档。 */
const tierWidth = ref(0)
let tierTimer: number | null = null

/** 当前布局的显示宽度。 */
const displayWidth = computed(() => {
    if (props.layout === 'masonry') {
        return masonryMetrics.value.columnWidth
    }
    if (props.layout === 'grid') {
        return matrixMetrics.value.tile
    }
    return 40
})

watch(
    displayWidth,
    (width) => {
        if (tierTimer !== null) {
            window.clearTimeout(tierTimer)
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

/** 小尺寸矩阵：隐藏悬停详情与操作，减少 DOM 与合成层。 */
const compactTiles = computed<boolean>(() => props.layout === 'grid' && zoom.value <= 1.25)

const { strictThumbnails } = usePreferences()
const devicePixelRatio = useDevicePixelRatio()

const { srcFor, upgradeTick } = useThumbLod({
    layout: () => props.layout,
    albumId: () => props.albumId,
    tileWidth: () => (tierWidth.value > 0 ? tierWidth.value : displayWidth.value),
    forceTiny: () => props.layout === 'grid' && zoom.value <= 0.5 && !strictThumbnails.value,
    strict: () => strictThumbnails.value,
    revision: () => props.thumbRevision,
    visible: () => visibleTiles.value,
    scrollTop,
    viewportHeight,
    scrolling,
    resizing,
    devicePixelRatio,
    onWarmed: () => emit('thumbs-warmed'),
})

/** 加载中的浮动提示。 */
const showFilling = computed(
    () => props.hasMore && (props.loadingMore || beyondLoaded.value) && props.items.length > 0,
)

/** 行距：键盘翻页用。 */
const rowStride = computed(() => {
    if (props.layout === 'masonry') {
        return Math.max(1, masonryMetrics.value.columnWidth)
    }
    if (props.layout === 'grid') {
        return Math.max(1, matrixMetrics.value.stride)
    }
    return listRowHeight
})

/** 画布内联样式。 */
const canvasStyle = computed<Record<string, string>>(() => {
    const style: Record<string, string> = { height: String(contentHeight.value) + 'px' }
    if (props.layout === 'grid') {
        style['--tile-radius'] = 'var(--px-radius-4)'
    }
    return style
})

/**
 * 单张瓦片的内联定位样式。
 *
 * @param tile 画布坐标
 * @param order 渲染顺序
 * @returns 内联样式
 */
function tileStyle(tile: PositionedAsset, order: number): Record<string, string> {
    return {
        width: String(tile.width) + 'px',
        height: String(tile.height) + 'px',
        transform: 'translate3d(' + String(tile.x) + 'px, ' + String(tile.y) + 'px, 0)',
        '--enter-delay': String(Math.min(order, 16) * 12) + 'ms',
    }
}

/**
 * 判断系统是否要求减少动态效果。
 *
 * @returns 减少动态时为 true
 */
function prefersReducedMotion(): boolean {
    return typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
        : false
}

/**
 * 把焦点滚进视口；虚拟化下按几何计算，不依赖目标是否已渲染。
 *
 * @param index 目标下标（相对已加载列表）
 * @returns 无
 */
function scrollFocusIntoView(index: number): void {
    const element = scroller.value
    const item = props.items[index]
    if (!element || !item) {
        return
    }
    const absolute = startIndex.value + index
    let top = 0
    let height = rowStride.value
    if (props.layout === 'masonry') {
        const tile = masonryGeometry.value.tiles[index]
        if (!tile) {
            return
        }
        top = tile.y
        height = tile.height
    } else if (props.layout === 'grid') {
        const row = Math.floor(absolute / columns.value)
        top = gutter.value + row * matrixMetrics.value.stride
        height = matrixMetrics.value.tile
    } else {
        top = listRowY(absolute)
    }
    const viewTop = element.scrollTop
    const viewBottom = viewTop + element.clientHeight
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth'
    if (top < viewTop) {
        element.scrollTo({ top: Math.max(0, top - 12), behavior })
    } else if (top + height > viewBottom) {
        element.scrollTo({ top: top + height - element.clientHeight + 12, behavior })
    }
}

/**
 * 键盘导航：方向键、Home/End、PageUp/PageDown、Shift 连选、Ctrl+A、Enter/Space/Delete。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    if (!props.selectionEnabled) {
        return
    }
    const target = event.target
    if (target instanceof HTMLElement && target.closest('input, textarea, select')) {
        return
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        selectAll(props.items.map((item) => item.id))
        return
    }
    if (event.key === 'Escape') {
        setSelection([])
        return
    }
    if (props.items.length === 0) {
        return
    }
    const current = focusIndex.value < 0 ? 0 : focusIndex.value
    const item = props.items[current]
    if (event.key === 'Enter') {
        event.preventDefault()
        emit('open', current)
        return
    }
    if (event.key === ' ') {
        event.preventDefault()
        if (item) {
            toggleSelect(current, item.id, { shiftKey: false })
            anchorIndex = current
        }
        return
    }
    if (event.key === 'Delete') {
        if (item && !props.trash) {
            event.preventDefault()
            emit('remove', item)
        }
        return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault()
        if (item) {
            focusIndex.value = current
            emit('context-menu', {
                asset: item,
                ...contextMenuPoint(current),
            })
        }
        return
    }
    const navKeys: ExplorerNavigationKey[] = [
        'ArrowLeft',
        'ArrowRight',
        'ArrowUp',
        'ArrowDown',
        'Home',
        'End',
        'PageUp',
        'PageDown',
    ]
    if (!navKeys.includes(event.key as ExplorerNavigationKey)) {
        return
    }
    event.preventDefault()
    const pageRows = Math.max(1, Math.floor(viewportHeight.value / rowStride.value))
    const next = nextExplorerIndex({
        current,
        count: props.items.length,
        columns: columns.value,
        pageRows,
        key: event.key as ExplorerNavigationKey,
    })
    if (next === null) {
        return
    }
    focusIndex.value = next
    const nextItem = props.items[next]
    if (event.shiftKey) {
        const anchor = anchorIndex < 0 ? current : anchorIndex
        setSelection([
            ...extendSelectionRange(
                props.items.map((entry) => entry.id),
                anchor,
                next,
                selected.value,
            ),
        ])
    } else if (nextItem) {
        setSelection([nextItem.id])
        anchorIndex = next
    }
    scrollFocusIntoView(next)
}

/** 触屏选择模式：长按进入后，轻点改为切换选中。 */
const touchSelectMode = ref(false)
/** 长按后抑制紧随其后的 click。 */
let suppressClickUntil = 0
/** 长按计时器与起点。 */
let longPressTimer: number | null = null
let longPressStart = { x: 0, y: 0 }

/**
 * 点击瓦片打开或选择。
 *
 * @param index 下标
 * @returns 无
 */
function onTileOpen(index: number): void {
    if (suppressClickUntil > Date.now()) {
        return
    }
    focusIndex.value = index
    anchorIndex = index
    const item = props.items[index]
    if (touchSelectMode.value && item) {
        toggleSelect(index, item.id, { shiftKey: false })
        anchorIndex = index
        return
    }
    emit('open', index)
}

/**
 * 转发瓦片选择事件。
 *
 * @param index 下标
 * @param id 资产 ID
 * @param event Shift 状态
 * @returns 无
 */
function onTileToggle(index: number, id: string, event: { shiftKey: boolean }): void {
    toggleSelect(index, id, event)
    anchorIndex = index
    focusIndex.value = index
}

/**
 * 处理瓦片指针按下：触屏/触控笔长按 480ms 切换选中。
 *
 * @param event 指针事件
 * @param index 下标
 * @param id 资产 ID
 * @returns 无
 */
function onTilePress(event: PointerEvent, index: number, id: string): void {
    if (event.pointerType === 'mouse') {
        return
    }
    longPressStart = { x: event.clientX, y: event.clientY }
    if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer)
    }
    longPressTimer = window.setTimeout(() => {
        longPressTimer = null
        suppressClickUntil = Date.now() + 700
        touchSelectMode.value = true
        toggleSelect(index, id, { shiftKey: false })
        anchorIndex = index
        focusIndex.value = index
    }, 480)
}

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
    const rect = element.getBoundingClientRect()
    return {
        x: clientX - rect.left + element.scrollLeft,
        y: clientY - rect.top + element.scrollTop,
    }
}

/**
 * 应用框选结果：默认替换选择，Ctrl/Cmd 时追加。
 *
 * @returns 无
 */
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
    const hits = marqueeHitIndices(loadedTiles.value, rect)
    const base = marqueeAdditive ? new Set(selected.value) : new Set<string>()
    for (const index of hits) {
        const item = props.items[index]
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
    if (!props.selectionEnabled) {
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
    if (longPressTimer !== null) {
        const moved =
            Math.abs(event.clientX - longPressStart.x) > 8 ||
            Math.abs(event.clientY - longPressStart.y) > 8
        if (moved) {
            window.clearTimeout(longPressTimer)
            longPressTimer = null
        }
    }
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
    if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer)
        longPressTimer = null
    }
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
    scroller.value?.releasePointerCapture?.(event.pointerId)
}

/**
 * 框选期间靠近上下边缘时自动滚动。
 *
 * @returns 无
 */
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
        const rect = element.getBoundingClientRect()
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

/**
 * 停止框选自动滚动。
 *
 * @returns 无
 */
function stopMarqueeScroll(): void {
    if (marqueeFrame !== null) {
        cancelAnimationFrame(marqueeFrame)
        marqueeFrame = null
    }
}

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
    if (!element || prefersReducedMotion()) {
        zoom.value = target
        tierWidth.value = displayWidth.value
        return
    }
    zooming.value = true
    if (zoomFrame !== null) {
        cancelAnimationFrame(zoomFrame)
    }
    const before = contentHeight.value
    const anchor = element.scrollTop + viewportHeight.value / 2
    const ratio = anchor / Math.max(1, before)
    const from = zoom.value
    const startedAt = performance.now()
    const durationMs = 180
    const step = (now: number): void => {
        const progress = Math.min(1, (now - startedAt) / durationMs)
        const eased = 1 - Math.pow(1 - progress, 3)
        zoom.value = from + (target - from) * eased
        const after = contentHeight.value
        element.scrollTop = Math.max(0, ratio * after - viewportHeight.value / 2)
        scrollTop.value = element.scrollTop
        if (progress < 1) {
            zoomFrame = requestAnimationFrame(step)
            return
        }
        zoom.value = target
        // 缩放结束后立刻提交目标档位，缩略图尽快换成清晰版本，避免长时间糊图。
        tierWidth.value = displayWidth.value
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
    if (props.layout !== 'grid' || !event.ctrlKey) {
        return
    }
    event.preventDefault()
    setZoom(stepGridZoom(zoom.value, event.deltaY < 0 ? 1 : -1))
}

/**
 * 计算键盘打开右键菜单时的屏幕坐标。
 *
 * 优先取焦点行的实际位置；行尚未渲染时退回滚动容器左上角。
 *
 * @param index 焦点行下标
 * @returns 视口坐标
 */
function contextMenuPoint(index: number): { x: number; y: number } {
    const element = scroller.value
    const tile = element?.querySelector<HTMLElement>(`[data-grid-index="${String(index)}"]`)
    const rect = tile?.getBoundingClientRect()
    if (rect) {
        return {
            x: Math.round(rect.left + 24),
            y: Math.round(rect.top + rect.height / 2),
        }
    }
    const host = element?.getBoundingClientRect()
    return { x: Math.round((host?.left ?? 0) + 24), y: Math.round((host?.top ?? 0) + 24) }
}

/**
 * 右键菜单。
 *
 * @param event 鼠标事件
 * @param asset 资产
 * @returns 无
 */
function onTileContextMenu(event: MouseEvent, asset: AssetSummary): void {
    emit('context-menu', { asset, x: event.clientX, y: event.clientY })
}

/**
 * 回到列表顶部；插件列表切换排序/筛选时使用。
 *
 * @returns 无
 */
function scrollToTop(): void {
    const element = scroller.value
    if (element) {
        element.scrollTop = 0
    }
    scrollTop.value = 0
}

defineExpose({ focusIndex, scrollTop, contentHeight, scrollToTop })

/** 指令未及时挂载时的兜底细滚动条。 */
let manualScrollbar: OverlayScrollbar | null = null

onMounted(() => {
    if (tierWidth.value === 0) {
        tierWidth.value = displayWidth.value
    }
    const element = scroller.value
    if (element && !element.classList.contains('px-scrollbar-host')) {
        manualScrollbar = attachOverlayScrollbar(element)
    }
})

onBeforeUnmount(() => {
    manualScrollbar?.dispose()
    manualScrollbar = null
    if (tierTimer !== null) {
        window.clearTimeout(tierTimer)
    }
    if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer)
    }
    if (zoomFrame !== null) {
        cancelAnimationFrame(zoomFrame)
    }
    stopMarqueeScroll()
})
</script>

<template>
    <div
        class="asset-collection"
        :class="[
            'asset-collection--' + props.layout,
            { 'asset-collection--bleed': props.bleed, 'asset-collection--zooming': zooming },
        ]"
        :style="props.inset ? undefined : { '--px-page-gutter': '0px' }"
    >
        <slot name="toolbar" />

        <div v-if="props.layout === 'list' && props.showHeader" class="asset-collection__head">
            <div
                class="asset-collection__head-row"
                :style="{
                    gridTemplateColumns: listLayout.template,
                    width: String(availableWidth) + 'px',
                }"
            >
                <span
                    v-for="column in listLayout.columns"
                    :key="column.key"
                    class="asset-collection__head-cell"
                    :class="{
                        'asset-collection__head-cell--num': column.align === 'end',
                        'asset-collection__head-cell--center': column.align === 'center',
                    }"
                >
                    {{ headerLabel(column) }}
                </span>
            </div>
        </div>

        <div
            ref="scroller"
            v-px-scrollbar
            class="asset-collection__scroller"
            data-asset-scroller
            :class="{
                'asset-collection__scroller--scrolling': scrolling,
                'asset-collection__scroller--marquee': marquee.active,
            }"
            tabindex="0"
            @scroll.passive="onScroll"
            @keydown="onKeydown"
            @wheel="onWheel"
            @pointerdown="onScrollerPointerDown"
            @pointermove="onScrollerPointerMove"
            @pointerup="onScrollerPointerUp"
            @pointercancel="onScrollerPointerUp"
        >
            <div
                class="asset-collection__canvas"
                :style="canvasStyle"
                role="listbox"
                aria-multiselectable="true"
            >
                <div
                    v-for="(tile, order) in visibleTiles"
                    :key="tile.item.id"
                    v-memo="[
                        tile.index,
                        tile.x,
                        tile.y,
                        tile.width,
                        tile.height,
                        isSelected(tile.item.id),
                        tile.item.favorite,
                        tile.item.filename,
                        props.thumbRevision,
                        upgradeTick,
                        tierWidth,
                        devicePixelRatio,
                        props.trash,
                        focusIndex === tile.index,
                        props.layout,
                    ]"
                    class="asset-collection__tile"
                    :class="'asset-collection__tile--' + props.layout"
                    :style="tileStyle(tile, order)"
                >
                    <!-- 列表固定走共享行：插槽只替换单元格内容，不替换行结构。 -->
                    <AssetTile
                        v-if="props.layout === 'list'"
                        :item="tile.item"
                        :layout="props.layout"
                        :src="srcFor(tile.item)"
                        :selected="isSelected(tile.item.id)"
                        :focused="focusIndex === tile.index"
                        :trash="props.trash"
                        :compact="compactTiles"
                        :columns="listLayout"
                        :grid-template="listLayout.template"
                        :index="tile.index"
                        @open="onTileOpen"
                        @toggle="onTileToggle"
                        @favorite="emit('favorite', $event)"
                        @remove="emit('remove', $event)"
                        @restore="emit('restore', $event)"
                        @purge="emit('purge', $event)"
                        @context-menu="onTileContextMenu"
                        @press="onTilePress"
                    >
                        <template v-if="$slots['list-cell']" #cell="cell">
                            <slot name="list-cell" v-bind="cell" />
                        </template>
                    </AssetTile>
                    <slot
                        v-else
                        name="tile"
                        :item="tile.item"
                        :index="tile.index"
                        :layout="props.layout"
                        :src="srcFor(tile.item)"
                        :selected="isSelected(tile.item.id)"
                        :focused="focusIndex === tile.index"
                        :compact="compactTiles"
                        :columns="null"
                    >
                        <AssetTile
                            :item="tile.item"
                            :layout="props.layout"
                            :src="srcFor(tile.item)"
                            :selected="isSelected(tile.item.id)"
                            :focused="focusIndex === tile.index"
                            :trash="props.trash"
                            :compact="compactTiles"
                            :columns="null"
                            :index="tile.index"
                            @open="onTileOpen"
                            @toggle="onTileToggle"
                            @favorite="emit('favorite', $event)"
                            @remove="emit('remove', $event)"
                            @restore="emit('restore', $event)"
                            @purge="emit('purge', $event)"
                            @context-menu="onTileContextMenu"
                            @press="onTilePress"
                        />
                    </slot>
                </div>

                <div class="asset-collection__tail">
                    <slot name="footer" />
                </div>

                <div v-if="props.items.length === 0" class="asset-collection__empty">
                    <slot name="empty" />
                </div>

                <div
                    v-if="props.loadingMore"
                    class="asset-collection__footer"
                    :style="{ top: String(windowBottom) + 'px' }"
                >
                    <PxSpin size="small" />
                    <span>{{ t('common.loading') }}</span>
                </div>
            </div>

            <div
                v-if="marquee.active"
                class="asset-collection__marquee"
                :style="marqueeStyle"
                aria-hidden="true"
            />

            <div v-if="showFilling" class="asset-collection__filling" aria-hidden="true">
                <PxSpin size="small" />
                <span>{{ t('common.loading') }}</span>
            </div>
        </div>

        <div
            v-if="props.layout === 'grid'"
            class="asset-collection__zoom"
            role="group"
            :aria-label="t('asset.zoom')"
        >
            <PxIconButton
                type="text"
                size="small"
                :label="t('asset.zoomOut')"
                placement="top"
                :disabled="zoom <= gridZoomMin"
                @click="setZoom(stepGridZoom(zoom, -1))"
            >
                <PxIcon name="zoom-out" :size="14" />
            </PxIconButton>
            <button
                type="button"
                class="asset-collection__zoom-value"
                :title="t('asset.zoomReset')"
                @click="setZoom(1)"
            >
                {{ gridZoomPercent(zoom) }}
            </button>
            <PxIconButton
                type="text"
                size="small"
                :label="t('asset.zoomIn')"
                placement="top"
                :disabled="zoom >= gridZoomMax"
                @click="setZoom(stepGridZoom(zoom, 1))"
            >
                <PxIcon name="zoom-in" :size="14" />
            </PxIconButton>
        </div>
    </div>
</template>

<style scoped>
.asset-collection {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

.asset-collection--bleed .asset-collection__head,
.asset-collection--bleed .asset-collection__scroller {
    margin-inline: calc(var(--px-page-gutter) * -1);
}

.asset-collection__head {
    flex: 0 0 auto;
    border-bottom: 1px solid var(--px-color-border-subtle);
    background: transparent;
}

.asset-collection__head-row {
    box-sizing: border-box;
    display: grid;
    height: var(--px-control-h-sm);
    align-items: center;
    margin-inline: var(--px-page-gutter);
    padding-inline: 8px;
    color: var(--px-color-text-3);
    column-gap: var(--px-space-12);
    font-size: var(--px-font-size-12);
}

.asset-collection__head-cell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.asset-collection__head-cell--num {
    text-align: end;
}

.asset-collection__head-cell--center {
    text-align: center;
}

.asset-collection__scroller {
    position: relative;
    flex: 1;
    background: transparent;
    scrollbar-width: none;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
    outline: none;
    overscroll-behavior: contain;
    touch-action: pan-y;
}

.asset-collection__scroller::-webkit-scrollbar {
    display: none;
}

.asset-collection__scroller--marquee {
    cursor: crosshair;
    user-select: none;
}

.asset-collection__canvas {
    position: relative;
    width: 100%;
}

.asset-collection__tile {
    position: absolute;
    top: 0;
    left: 0;
}

.asset-collection__tile > .asset-tile {
    position: absolute;
    width: 100%;
    height: 100%;
    transform: none;
}

.asset-collection__tail {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
}

.asset-collection__canvas > * {
    animation: asset-tile-in 220ms var(--px-ease-emphasized) both;
    animation-delay: var(--enter-delay, 0ms);
}

/* 缩放过场中不再播放瓦片进场动画，避免合成层整屏闪动。 */
.asset-collection--zooming .asset-collection__canvas > * {
    animation: none;
}

/* 瀑布流只在列宽/排序变化时滑动到新位置；滚动窗口复用同一批 DOM。 */
.asset-collection--masonry .asset-collection__canvas > .asset-tile {
    transition: transform 220ms var(--px-ease-emphasized);
}

@keyframes asset-tile-in {
    from {
        opacity: 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .asset-collection__canvas > * {
        animation: none;
    }

    .asset-collection--masonry .asset-collection__canvas > .asset-tile {
        transition: none;
    }
}

.asset-collection__marquee {
    position: fixed;
    z-index: var(--px-z-sticky);
    border: 1px solid var(--px-color-brand);
    border-radius: var(--px-radius-4);
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    pointer-events: none;
}

.asset-collection__empty {
    position: absolute;
    display: flex;
    align-items: center;
    justify-content: center;
    inset: 0;
    color: var(--px-color-text-3);
}

.asset-collection__footer {
    position: absolute;
    right: 0;
    left: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.asset-collection__filling {
    position: sticky;
    bottom: var(--px-space-12);
    display: flex;
    width: fit-content;
    align-items: center;
    gap: var(--px-space-8);
    margin-inline: auto;
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    pointer-events: none;
}

.asset-collection__zoom {
    position: absolute;
    right: var(--px-space-16);
    bottom: var(--px-space-16);
    display: flex;
    align-items: center;
    gap: var(--px-space-2);
    padding: var(--px-space-2);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    box-shadow: var(--px-shadow-1);
    backdrop-filter: blur(var(--px-media-blur-thin));
}

.asset-collection__zoom-value {
    min-width: 44px;
    padding: 0 var(--px-space-4);
    border: none;
    background: transparent;
    color: var(--px-color-text-3);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-11);
    font-variant-numeric: tabular-nums;
    line-height: 24px;
    text-align: center;
}

.asset-collection__zoom-value:hover {
    color: var(--px-color-text-1);
}
</style>
