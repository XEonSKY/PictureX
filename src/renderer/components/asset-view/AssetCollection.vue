<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onMounted, ref } from 'vue'
import { attachOverlayScrollbar } from '../../design-system/scrollbar.ts'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import type { OverlayScrollbar } from '../../design-system/scrollbar.ts'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../../util/asset-layout'
import { useAssetCollectionLayout } from '../../util/asset-grid/use-asset-collection-layout'
import { useAssetKeyboard } from '../../util/asset-grid/use-asset-keyboard'
import { useAssetMarquee } from '../../util/asset-grid/use-asset-marquee'
import { useAssetSelection } from '../../util/asset-grid/use-asset-selection'
import { useAssetThumbResign } from '../../util/asset-grid/use-asset-resign'
import { useAssetZoomAnimation } from '../../util/asset-grid/use-asset-zoom'
import { useThumbLod } from '../../util/asset-grid/use-thumb-lod'
import {
    gridZoomMax,
    gridZoomMin,
    gridZoomPercent,
    stepGridZoom,
} from '../../util/asset-grid/use-grid-zoom'
import type { AssetListColumn } from '../../util/asset-grid/list-columns'
import { listRowY } from '../../util/asset-grid/list-geometry'
import type { PositionedAsset } from '../../util/asset-grid/types'
import { matrixVisibleRange } from '../../util/asset-grid/matrix-geometry'
import { usePreferences } from '../../util/preferences'
import {
    classifyThumbPriority,
    useDevicePixelRatio,
    type ThumbPriority,
} from '../../util/thumbnail-lod'
import { t } from '../../util/i18n'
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
        albumId?: number
        /** 受控选中集合（资产 ID） */
        selectedIds?: string[]
        /** 当前窗口在完整列表中的起始下标 */
        startIndex?: number
        /** 滚动宿主是否贴满整行（页面边距由内部几何处理） */
        bleed?: boolean
        /** 是否启用内置选择/框选/快捷键；模块自定义卡片时可关闭 */
        selectionEnabled?: boolean
        /** 列表布局是否渲染内置表头；模块自定义列表可关闭 */
        showHeader?: boolean
        /** 是否在内容两侧保留页面边距；模块内容已对齐页面时关闭 */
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
        albumId: 0,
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
    seek: [index: number]
}>()

/** 受控选择与键盘焦点。 */
const { isSelected, selected, toggleSelect, selectAll, setSelection } = useAssetSelection({
    items: () => props.items,
    selectedIds: () => props.selectedIds,
    onSelectionChange: (ids) => emit('selection-change', ids),
})

const { strictThumbnails, lowResourceMode } = usePreferences()

/** 布局几何、虚拟化窗口与滚动桥接。 */
const {
    scroller,
    viewportWidth: _viewportWidth,
    viewportHeight,
    scrollTop,
    gutter,
    zooming,
    startIndex: _startIndex,
    totalCount: _totalCount,
    zoom,
    columns,
    masonryGeometry,
    matrixMetrics,
    contentHeight,
    onScroll,
    scrolling,
    visibleTiles,
    loadedTiles,
    tierWidth,
    displayWidth,
    compactTiles,
    rowStride,
    canvasStyle,
    listLayout,
    availableWidth,
    disposeLayout,
} = useAssetCollectionLayout({
    items: () => props.items,
    layout: () => props.layout,
    trash: () => props.trash,
    hasMore: () => props.hasMore,
    loadingMore: () => props.loadingMore,
    total: () => props.total,
    startIndex: () => props.startIndex,
    listColumns: () => props.listColumns,
    selectionEnabled: () => props.selectionEnabled,
    lowResourceMode: () => lowResourceMode.value,
    onLoadMore: () => emit('load-more'),
    onSeek: (index) => emit('seek', index),
})
void _viewportWidth
void _startIndex
void _totalCount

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

const devicePixelRatio = useDevicePixelRatio()

const { srcFor } = useThumbLod({
    layout: () => props.layout,
    tileWidth: () => (tierWidth.value > 0 ? tierWidth.value : displayWidth.value),
    forceTiny: () => props.layout === 'grid' && zoom.value <= 0.5 && !strictThumbnails.value,
    strict: () => strictThumbnails.value,
    revision: () => props.thumbRevision,
    devicePixelRatio,
})

/** 缩略图签名过期后的原地重签。 */
const { tileSrc, onTileResign } = useAssetThumbResign({ srcFor })

/**
 * 瓦片缩略图加载优先级：可见区 high、近屏 low、远屏 lazy。
 *
 * @param tile 瓦片几何
 * @returns 加载优先级
 */
function thumbPriority(tile: PositionedAsset): ThumbPriority {
    return classifyThumbPriority(tile, scrollTop.value, viewportHeight.value)
}

/**
 * 跨区跳转等待新窗口期间，为尚未加载的可见行铺骨架占位。
 *
 * 只覆盖可见区里不在已加载窗口范围内的行：页面不会整片空白，
 * 也不会因为旧窗口停在远处而只剩底部一条缩略图。
 */
const waitingTiles = computed(() => {
    if (
        props.layout !== 'grid' ||
        props.items.length === 0 ||
        viewportHeight.value <= 0 ||
        _totalCount.value <= 0
    ) {
        return []
    }
    const metrics = matrixMetrics.value
    const range = matrixVisibleRange({
        metrics,
        scrollTop: scrollTop.value,
        viewportHeight: viewportHeight.value,
        overscan: 0,
        count: _totalCount.value,
    })
    const firstLoadedRow = Math.floor(startIndexValue() / Math.max(1, metrics.columns))
    const lastLoadedRow = Math.floor(
        (startIndexValue() + props.items.length - 1) / Math.max(1, metrics.columns),
    )
    const tiles: { key: number; x: number; y: number; size: number }[] = []
    for (let row = range.startRow; row < range.endRow; row += 1) {
        if (row >= firstLoadedRow && row <= lastLoadedRow) {
            continue
        }
        for (let column = 0; column < metrics.columns; column += 1) {
            const absolute = row * metrics.columns + column
            if (absolute >= _totalCount.value) {
                break
            }
            tiles.push({
                key: absolute,
                x: gutter.value + column * metrics.stride,
                y: gutter.value + row * metrics.stride,
                size: metrics.tile,
            })
        }
    }
    return tiles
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
    const absolute = startIndexValue() + index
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

/** 窗口起始下标（与布局组合式同口径）。 */
function startIndexValue(): number {
    return Math.max(0, Math.floor(props.startIndex))
}

/** 键盘导航与焦点。 */
const { focusIndex, setFocus, setAnchor, onKeydown } = useAssetKeyboard({
    items: () => props.items,
    selectionEnabled: () => props.selectionEnabled,
    trash: () => props.trash,
    columns: () => columns.value,
    viewportHeight: () => viewportHeight.value,
    rowStride: () => rowStride.value,
    selected: () => selected.value,
    selectAll,
    setSelection,
    toggleSelect,
    onOpen: (index) => emit('open', index),
    onRemove: (asset) => emit('remove', asset),
    onContextMenu: (payload) => emit('context-menu', payload),
    contextMenuPoint,
    scrollFocusIntoView,
})

/** 触屏选择模式：长按进入后，轻点改为切换选中。 */
const touchSelectMode = ref(false)
/** 长按后抑制紧随其后的 click。 */
let suppressClickUntil = 0
/** 长按计时器与起点。 */
let longPressTimer: number | null = null
let longPressStart = { x: 0, y: 0 }

/** 取消长按计时器。 */
function cancelLongPress(): void {
    if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer)
        longPressTimer = null
    }
}

/** 指针移动超过阈值时取消长按。 */
function cancelLongPressIfMoved(clientX: number, clientY: number): void {
    if (longPressTimer === null) {
        return
    }
    const moved =
        Math.abs(clientX - longPressStart.x) > 8 || Math.abs(clientY - longPressStart.y) > 8
    if (moved) {
        cancelLongPress()
    }
}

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
    setFocus(index)
    setAnchor(index)
    const item = props.items[index]
    if (touchSelectMode.value && item) {
        toggleSelect(index, item.id, { shiftKey: false })
        setAnchor(index)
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
    setAnchor(index)
    setFocus(index)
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
    cancelLongPress()
    longPressTimer = window.setTimeout(() => {
        longPressTimer = null
        suppressClickUntil = Date.now() + 700
        touchSelectMode.value = true
        toggleSelect(index, id, { shiftKey: false })
        setAnchor(index)
        setFocus(index)
    }, 480)
}

/** 空白区拖拽框选。 */
const {
    marquee,
    marqueeStyle,
    onScrollerPointerDown,
    onScrollerPointerMove,
    onScrollerPointerUp,
    stopMarqueeScroll,
} = useAssetMarquee({
    scroller,
    items: () => props.items,
    selectionEnabled: () => props.selectionEnabled,
    loadedTiles: () => loadedTiles.value,
    selected: () => selected.value,
    setSelection,
    touchSelectMode,
    onPointerMoveCheck: cancelLongPressIfMoved,
    onPointerUpCheck: cancelLongPress,
})

/** 矩阵缩放过渡与 Ctrl+滚轮。 */
const { setZoom, attachZoomWheel, disposeZoom } = useAssetZoomAnimation({
    scroller,
    viewportHeight: () => viewportHeight.value,
    contentHeight: () => contentHeight.value,
    displayWidth: () => displayWidth.value,
    tierWidth,
    zoom,
    zooming,
    scrollTop,
    layout: () => props.layout,
    prefersReducedMotion,
})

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
 * 回到列表顶部；模块列表切换排序/筛选时使用。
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
    attachZoomWheel()
    if (tierWidth.value === 0) {
        tierWidth.value = displayWidth.value
    }
    const element = scroller.value
    if (element && !element.classList.contains('px-scrollbar-host')) {
        manualScrollbar = attachOverlayScrollbar(element)
    }
})

// KeepAlive 缓存页移出文档时浏览器会把滚动位置归零；回到该页时按记录位置写回，
// 否则已加载窗口停在远处而视口在顶部，整块网格看起来像空了。
onActivated(() => {
    const element = scroller.value
    if (!element) {
        return
    }
    const target = scrollTop.value
    if (target <= 0) {
        return
    }
    let remaining = 4
    const restore = (): void => {
        if (!element.isConnected) {
            return
        }
        if (Math.abs(element.scrollTop - target) >= 1) {
            element.scrollTop = target
        }
        remaining -= 1
        if (remaining > 0 && Math.abs(element.scrollTop - target) >= 1) {
            window.requestAnimationFrame(restore)
        }
    }
    restore()
})

onBeforeUnmount(() => {
    manualScrollbar?.dispose()
    manualScrollbar = null
    disposeLayout()
    cancelLongPress()
    disposeZoom()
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
                    v-for="tile in waitingTiles"
                    :key="'wait:' + tile.key"
                    class="asset-collection__waiting"
                    :style="{
                        width: String(tile.size) + 'px',
                        height: String(tile.size) + 'px',
                        transform:
                            'translate3d(' + String(tile.x) + 'px, ' + String(tile.y) + 'px, 0)',
                    }"
                    aria-hidden="true"
                />
                <div
                    v-for="(tile, order) in visibleTiles"
                    :key="props.layout + ':' + tile.item.id"
                    class="asset-collection__tile"
                    :class="'asset-collection__tile--' + props.layout"
                    :style="tileStyle(tile, order)"
                >
                    <!-- 列表固定走共享行：插槽只替换单元格内容，不替换行结构。 -->
                    <AssetTile
                        v-if="props.layout === 'list'"
                        :item="tile.item"
                        :layout="props.layout"
                        :src="tileSrc(tile.item)"
                        :selected="isSelected(tile.item.id)"
                        :focused="focusIndex === tile.index"
                        :trash="props.trash"
                        :compact="compactTiles"
                        :columns="listLayout"
                        :grid-template="listLayout.template"
                        :index="tile.index"
                        :priority="thumbPriority(tile)"
                        :defer-load="scrolling"
                        @open="onTileOpen"
                        @toggle="onTileToggle"
                        @favorite="emit('favorite', $event)"
                        @remove="emit('remove', $event)"
                        @restore="emit('restore', $event)"
                        @purge="emit('purge', $event)"
                        @context-menu="onTileContextMenu"
                        @press="onTilePress"
                        @thumb-resign="onTileResign"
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
                        :src="tileSrc(tile.item)"
                        :selected="isSelected(tile.item.id)"
                        :focused="focusIndex === tile.index"
                        :compact="compactTiles"
                        :columns="null"
                    >
                        <AssetTile
                            :item="tile.item"
                            :layout="props.layout"
                            :src="tileSrc(tile.item)"
                            :selected="isSelected(tile.item.id)"
                            :focused="focusIndex === tile.index"
                            :trash="props.trash"
                            :compact="compactTiles"
                            :columns="null"
                            :index="tile.index"
                            :priority="thumbPriority(tile)"
                            :defer-load="scrolling"
                            @open="onTileOpen"
                            @toggle="onTileToggle"
                            @favorite="emit('favorite', $event)"
                            @remove="emit('remove', $event)"
                            @restore="emit('restore', $event)"
                            @purge="emit('purge', $event)"
                            @context-menu="onTileContextMenu"
                            @press="onTilePress"
                            @thumb-resign="onTileResign"
                        />
                    </slot>
                </div>

                <div class="asset-collection__tail">
                    <slot name="footer" />
                </div>

                <div v-if="props.items.length === 0" class="asset-collection__empty">
                    <slot name="empty" />
                </div>
            </div>

            <div
                v-if="marquee.active"
                class="asset-collection__marquee"
                :style="marqueeStyle"
                aria-hidden="true"
            />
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

<style scoped src="./asset-collection.css"></style>
