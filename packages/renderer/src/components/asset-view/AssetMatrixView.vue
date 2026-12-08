<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { PxIcon, PxIconButton, PxSelectMark, PxSpin } from '@xeonsky/app-ui'
import type { AssetSummary } from '@picturex/contracts'
import { matchedAssetBadges } from '../../lib/plugin-registry'
import {
    gridZoomMax,
    gridZoomMin,
    gridZoomPercent,
    snapGridZoom,
    stepGridZoom,
    useGridZoom,
} from '../../lib/asset-grid/use-grid-zoom'
import { useAssetScroll } from '../../lib/asset-grid/use-asset-scroll'
import { useAssetSelection } from '../../lib/asset-grid/use-asset-selection'
import { useRovingFocus } from '../../lib/asset-grid/roving-focus'
import { useThumbLod } from '../../lib/asset-grid/use-thumb-lod'
import {
    matrixContentHeight,
    matrixTiles,
    matrixVisibleRange,
    resolveMatrixMetrics,
} from '../../lib/asset-grid/matrix-geometry'
import { t } from '../../lib/i18n'
import { usePreferences } from '../../lib/preferences'
import { useDevicePixelRatio } from '../../lib/thumbnail-lod'
import AssetThumb from './AssetThumb.vue'
import AssetTileActions from './AssetTileActions.vue'

const props = withDefaults(
    defineProps<{
        /** 已加载的资产 */
        items: AssetSummary[]
        /** 是否回收站 */
        trash?: boolean
        /** 是否还有下一页 */
        hasMore?: boolean
        /** 是否正在加载下一页 */
        loadingMore?: boolean
        /** 当前过滤条件下的资产总数 */
        total?: number
        /** 缩略图版本号 */
        thumbRevision?: number
        /** 宿主相册 id */
        albumId?: string
        /** 受控选中集合（资产 ID）；由宿主持有，切换视图时不丢选择 */
        selectedIds?: string[]
        /** 当前窗口在完整列表中的起始下标；滚动条跳转时按窗口渲染 */
        startIndex?: number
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
    },
)

const emit = defineEmits<{
    open: [index: number]
    favorite: [asset: AssetSummary]
    remove: [asset: AssetSummary]
    restore: [asset: AssetSummary]
    /** 从回收站彻底删除 */
    purge: [asset: AssetSummary]
    'selection-change': [ids: string[]]
    'context-menu': [payload: { asset: AssetSummary; x: number; y: number }]
    'load-more': []
    'thumbs-warmed': []
    /** 请求直接跳到完整列表的某个下标 */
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

/** 缩放动画是否进行中；期间不提交新档位，避免整屏换图。 */
const zooming = ref(false)

/** 共享缩放比例。 */
const zoom = useGridZoom()

/** 严格清晰度：缩略图档位不得小于显示像素，小图只作临时降级。 */
const { strictThumbnails } = usePreferences()

const { isSelected, toggleSelect, selectAll } = useAssetSelection({
    items: () => props.items,
    selectedIds: () => props.selectedIds,
    onSelectionChange: (ids) => emit('selection-change', ids),
})

/** 网格键盘导航：方向键移动焦点，空格勾选，Enter 打开，Ctrl+A 全选。 */
const { focusIndex, onKeydown: onGridKeydown } = useRovingFocus({
    items: () => props.items,
    columns: () => metrics.value.columns,
    onOpen: (index) => emit('open', index),
    onToggle: (index, id) => toggleSelect(index, id, { shiftKey: false }),
    onSelectAll: () => selectAll(props.items.map((item) => item.id)),
})

/** 窗口在完整列表中的起始下标。 */
const startIndex = computed(() => Math.max(0, Math.floor(props.startIndex)))

/** 窗口顶部在画布上的像素位置。 */
const windowTop = computed(
    () =>
        gutter.value + Math.floor(startIndex.value / metrics.value.columns) * metrics.value.stride,
)

/** 窗口底部在画布上的像素位置。 */
const windowBottom = computed(() =>
    matrixContentHeight(metrics.value, startIndex.value + props.items.length, gutter.value),
)

const { onScroll, scrolling, beyondLoaded, resizing } = useAssetScroll({
    scroller,
    viewportWidth,
    viewportHeight,
    scrollTop,
    gutter,
    items: () => props.items,
    layout: () => 'grid',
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
        const row = Math.max(0, Math.floor((offsetTop - gutter.value) / metrics.value.stride))
        return Math.min(totalCount.value - 1, row * metrics.value.columns)
    },
    onSeek: (index) => emit('seek', index),
})

/** 矩阵几何参数。 */
const metrics = computed(() =>
    resolveMatrixMetrics({
        viewportWidth: viewportWidth.value,
        gutter: gutter.value,
        zoom: zoom.value,
    }),
)

/** 总数：已加载数量与远端总数取大者。 */
const totalCount = computed(() => {
    const total = props.total
    if (total === undefined || !Number.isFinite(total)) {
        return startIndex.value + props.items.length
    }
    return Math.max(startIndex.value + props.items.length, Math.floor(total))
})

/** 画布高度。 */
const contentHeight = computed(() =>
    matrixContentHeight(metrics.value, totalCount.value, gutter.value),
)

/** 已加载部分高度，用于分页触发与加载提示定位。 */
const loadedHeight = computed(() => windowBottom.value)

/** 上下缓冲：拖动窗口时归零，只渲染真正可见的行。 */
const overscan = computed(() => {
    if (resizing.value) {
        return 0
    }
    return Math.max(120, Math.min(640, Math.round(metrics.value.stride * 2)))
})

/** 可见瓦片。 */
const visibleTiles = computed(() => {
    const range = matrixVisibleRange({
        metrics: metrics.value,
        scrollTop: scrollTop.value,
        viewportHeight: viewportHeight.value,
        overscan: overscan.value,
        count: totalCount.value,
    })
    return matrixTiles({
        items: props.items,
        metrics: metrics.value,
        startRow: range.startRow,
        endRow: range.endRow,
        gutter: gutter.value,
        offset: startIndex.value,
    })
})

/** 追踪设备像素比，让高分屏请求更清晰的缩略图。 */
const devicePixelRatio = useDevicePixelRatio()

/**
 * 档位基准宽度。
 *
 * 缩放动画与拖动窗口时瓦片宽度每帧都在变，若直接拿它选档位，档位会在边界上反复跳；
 * 这里只在尺寸稳定后提交一次，动画期间沿用上一档。
 */
const tierTile = ref(0)

/** 档位基准的提交计时器。 */
let tierTimer: number | null = null

watch(
    () => metrics.value.tile,
    (tile) => {
        if (tierTimer !== null) {
            window.clearTimeout(tierTimer)
        }
        if (zooming.value || resizing.value) {
            return
        }
        tierTimer = window.setTimeout(() => {
            tierTimer = null
            tierTile.value = tile
        }, 120)
    },
    { immediate: true },
)

const { srcFor, upgradeTick } = useThumbLod({
    layout: () => 'grid',
    albumId: () => props.albumId,
    tileWidth: () => (tierTile.value > 0 ? tierTile.value : metrics.value.tile),
    forceTiny: () => !strictThumbnails.value && zoom.value <= 0.5,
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

/** 瓦片是否进入微型模式：不挂文件名与悬停按钮。 */
const microTiles = computed(() => metrics.value.tile < 72)

/** 瓦片是否进入紧凑模式：不挂悬停按钮。 */
const compactTiles = computed(() => metrics.value.tile < 96)

/** 同屏瓦片过多时关闭骨架呼吸，避免几百个无限动画。 */
const denseTiles = computed(() => visibleTiles.value.length > 300)

/** 是否显示文件名浮层。 */
const showCaptions = computed(() => metrics.value.tile >= 112)

/** 是否显示加载中的浮动提示。 */
const showFilling = computed(
    () => props.hasMore && (props.loadingMore || beyondLoaded.value) && props.items.length > 0,
)

/** 缩放动画的帧句柄。 */
let zoomFrame: number | null = null

/** 缩放过渡时长（毫秒）：短到不打断浏览，又足够看出尺寸变化。 */
const zoomDuration = 180

/**
 * 系统是否要求减少动态效果。
 *
 * @returns 需要减少动态时为真
 */
function prefersReducedMotion(): boolean {
    try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches
    } catch {
        return false
    }
}

/**
 * 平滑缩放到目标档位，并保持视口中心的内容不动。
 *
 * 定格动画由 JS 逐帧推进而不是 CSS 过渡：瓦片尺寸与列数都是计算出来的，
 * 逐帧改比例才能让列数整档跳变与图片尺寸变化同时完成，不会先拉伸再重排。
 * 系统开启「减少动态效果」时直接落到目标档位，滚动锚点照旧校正。
 *
 * @param target 目标比例
 * @returns 无
 */
function animateZoomTo(target: number): void {
    const element = scroller.value
    const from = zoom.value
    const to = snapGridZoom(target)
    if (!element || Math.abs(to - from) < 0.001) {
        return
    }
    const before = contentHeight.value
    const anchorTop = element.scrollTop + viewportHeight.value / 2
    const ratio = anchorTop / Math.max(1, before)
    /**
     * 写入一帧比例并校正滚动锚点。
     *
     * @param value 该帧的缩放比例
     * @returns 无
     */
    const apply = (value: number): void => {
        zoom.value = value
        const after = contentHeight.value
        element.scrollTop = Math.max(0, ratio * after - viewportHeight.value / 2)
        scrollTop.value = element.scrollTop
    }
    if (zoomFrame !== null) {
        cancelAnimationFrame(zoomFrame)
        zoomFrame = null
    }
    if (prefersReducedMotion()) {
        apply(to)
        zooming.value = false
        return
    }
    zooming.value = true
    const start = performance.now()
    const step = (now: number): void => {
        const progress = Math.min(1, (now - start) / zoomDuration)
        const eased = 1 - Math.pow(1 - progress, 3)
        apply(from + (to - from) * eased)
        if (progress < 1) {
            zoomFrame = requestAnimationFrame(step)
            return
        }
        zoom.value = to
        zoomFrame = null
        zooming.value = false
    }
    zoomFrame = requestAnimationFrame(step)
}

/**
 * 放大或缩小一档。
 *
 * @param direction 方向：1 放大，-1 缩小
 * @returns 无
 */
function zoomBy(direction: 1 | -1): void {
    animateZoomTo(stepGridZoom(zoom.value, direction))
}

/** 本轮滚轮事件是否已消耗；一次滚动只推进一档，避免连续堆叠动画。 */
let wheelLocked = false

/**
 * Ctrl + 滚轮缩放矩阵。
 *
 * @param event 滚轮事件
 * @returns 无
 */
function onWheel(event: WheelEvent): void {
    if (!event.ctrlKey) {
        return
    }
    event.preventDefault()
    if (wheelLocked || zooming.value) {
        return
    }
    wheelLocked = true
    window.setTimeout(() => {
        wheelLocked = false
    }, 120)
    zoomBy(event.deltaY < 0 ? 1 : -1)
}

/**
 * 转发瓦片的右键菜单。
 *
 * @param event 鼠标事件
 * @param asset 资产摘要
 * @returns 无
 */
function onContextMenu(event: MouseEvent, asset: AssetSummary): void {
    emit('context-menu', { asset, x: event.clientX, y: event.clientY })
}

onMounted(() => {
    if (tierTile.value === 0) {
        tierTile.value = metrics.value.tile
    }
})

onBeforeUnmount(() => {
    if (zoomFrame !== null) {
        cancelAnimationFrame(zoomFrame)
        zoomFrame = null
    }
    if (tierTimer !== null) {
        window.clearTimeout(tierTimer)
        tierTimer = null
    }
})
</script>

<template>
    <div class="matrix" :class="{ 'matrix--dense': denseTiles, 'matrix--scrolling': scrolling }">
        <div
            ref="scroller"
            v-px-scrollbar
            class="matrix__scroll"
            data-asset-scroller
            @keydown="onGridKeydown"
            @scroll.passive="onScroll"
            @wheel="onWheel"
        >
            <div
                class="matrix__canvas"
                :style="{
                    height: `${String(contentHeight)}px`,
                    '--matrix-radius': `${String(metrics.radius)}px`,
                }"
            >
                <div
                    v-for="entry in visibleTiles"
                    :key="entry.item.id"
                    v-memo="[
                        entry.index,
                        entry.x,
                        entry.y,
                        entry.width,
                        entry.height,
                        isSelected(entry.item.id),
                        entry.item.favorite,
                        entry.item.filename,
                        entry.item.width,
                        entry.item.height,
                        props.thumbRevision,
                        upgradeTick,
                        tierTile,
                        devicePixelRatio,
                        denseTiles,
                        microTiles,
                        compactTiles,
                        props.trash,
                        focusIndex === entry.index,
                    ]"
                    class="matrix__tile"
                    :class="{
                        'matrix__tile--selected': isSelected(entry.item.id),
                        'matrix__tile--micro': microTiles,
                        'matrix__tile--compact': compactTiles,
                    }"
                    :style="{
                        width: `${String(entry.width)}px`,
                        height: `${String(entry.height)}px`,
                        transform: `translate3d(${String(entry.x)}px, ${String(entry.y)}px, 0)`,
                    }"
                    role="button"
                    :data-grid-index="entry.index"
                    :tabindex="focusIndex === entry.index ? 0 : -1"
                    :aria-label="entry.item.filename"
                    :aria-pressed="isSelected(entry.item.id)"
                    @focus="focusIndex = entry.index"
                    @click="emit('open', entry.index)"
                    @contextmenu.prevent="onContextMenu($event, entry.item)"
                >
                    <AssetThumb :src="srcFor(entry.item)" :animate="!denseTiles" />
                    <span v-if="showCaptions" class="matrix__scrim" aria-hidden="true" />
                    <span v-if="showCaptions" class="matrix__caption">
                        <span class="matrix__name">{{ entry.item.filename }}</span>
                        <span class="matrix__dims px-numeric">
                            {{ entry.item.width }} &times; {{ entry.item.height }}
                        </span>
                    </span>
                    <PxSelectMark
                        v-if="!microTiles"
                        class="matrix__select"
                        size="sm"
                        :selected="isSelected(entry.item.id)"
                        :label="isSelected(entry.item.id) ? t('asset.deselect') : t('asset.select')"
                        @toggle="toggleSelect(entry.index, entry.item.id, $event)"
                    />
                    <span
                        v-for="badge in matchedAssetBadges(entry.item)"
                        :key="badge.key"
                        class="matrix__badge"
                    >
                        {{ t(badge.labelKey) }}
                    </span>
                    <span v-if="entry.item.favorite && !props.trash" class="matrix__star">
                        <PxIcon name="star-filled" :size="12" />
                    </span>
                    <span v-if="!compactTiles" class="matrix__actions">
                        <AssetTileActions
                            :item="entry.item"
                            :trash="props.trash"
                            @favorite="emit('favorite', $event)"
                            @remove="emit('remove', $event)"
                            @restore="emit('restore', $event)"
                            @purge="emit('purge', $event)"
                        />
                    </span>
                </div>
                <div
                    v-if="props.loadingMore"
                    class="matrix__footer"
                    :style="{ top: `${String(loadedHeight)}px` }"
                >
                    <PxSpin size="small" />
                    <span class="matrix__footer-text">{{ t('common.loading') }}</span>
                </div>
            </div>
            <div v-if="showFilling" class="matrix__filling" aria-hidden="true">
                <PxSpin size="small" />
                <span class="matrix__footer-text">{{ t('common.loading') }}</span>
            </div>
        </div>

        <!-- 缩放控制常驻右下角：三个按钮一档一档走，百分比可点回 100%。 -->
        <div class="matrix__zoom" role="group" :aria-label="t('asset.zoom')">
            <PxIconButton
                class="matrix__zoom-button"
                type="text"
                size="small"
                :label="t('asset.zoomOut')"
                placement="top"
                :disabled="zoom <= gridZoomMin"
                @click="zoomBy(-1)"
            >
                <PxIcon name="zoom-out" :size="14" />
            </PxIconButton>
            <button
                type="button"
                class="matrix__zoom-value"
                :title="t('asset.zoomReset')"
                @click="animateZoomTo(1)"
            >
                {{ gridZoomPercent(zoom) }}
            </button>
            <PxIconButton
                class="matrix__zoom-button"
                type="text"
                size="small"
                :label="t('asset.zoomIn')"
                placement="top"
                :disabled="zoom >= gridZoomMax"
                @click="zoomBy(1)"
            >
                <PxIcon name="zoom-in" :size="14" />
            </PxIconButton>
        </div>
    </div>
</template>

<style scoped>
.matrix {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

/* 唯一的滚动容器：纵向滚动，横向绝不出现第二条滚动条。 */
.matrix__scroll {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
}

.matrix__canvas {
    position: relative;
    width: 100%;
}

/* 瓦片用绝对定位 + translate3d：位置变化只走合成，不触发布局。 */
.matrix__tile {
    position: absolute;
    top: 0;
    left: 0;
    overflow: hidden;
    border-radius: var(--matrix-radius);
    background: var(--px-color-bg-3);
    cursor: pointer;
    contain: layout paint style;
    outline: none;
    /* 新进场的瓦片淡入；缩放与列数变化由 JS 逐帧写几何，CSS 不再叠过渡。 */
    animation: matrix-tile-in 160ms var(--px-ease-standard) both;
}

@keyframes matrix-tile-in {
    from {
        opacity: 0;
    }
}

@media (prefers-reduced-motion: reduce) {
    .matrix__tile {
        animation: none;
    }
}

.matrix__tile:hover {
    outline: 1px solid var(--px-color-border-strong);
    outline-offset: -1px;
}

.matrix__tile--selected {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

.matrix__tile:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

/* 极密档：只有 1px 分隔缝，边界靠悬停与选中描边提示。 */
.matrix__tile--micro {
    border-radius: 0;
}

.matrix__scrim {
    position: absolute;
    display: block;
    height: 56px;
    right: 0;
    bottom: 0;
    left: 0;
    background: linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent);
    pointer-events: none;
}

.matrix__caption {
    position: absolute;
    display: flex;
    right: 8px;
    bottom: 6px;
    left: 8px;
    flex-direction: column;
    gap: 1px;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    pointer-events: none;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

/* 矩阵只在悬停时显示文件名与尺寸，平时让画面占满。 */
.matrix__tile:hover .matrix__caption,
.matrix__tile:focus-visible .matrix__caption {
    opacity: 1;
}

.matrix__scrim {
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.matrix__tile:hover .matrix__scrim,
.matrix__tile:focus-visible .matrix__scrim {
    opacity: 1;
}

.matrix__name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.matrix__dims {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

/* 选择按钮默认藏在左上角，悬停或已选中时浮现。 */
.matrix__select {
    position: absolute;
    top: 6px;
    left: 6px;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

/* 悬停或已选中时露出：选中态本身的品牌色由 PxSelectMark 负责。 */
.matrix__tile:hover .matrix__select,
.matrix__select[aria-checked='true'],
.matrix__select:focus-visible {
    opacity: 1;
}

.matrix__badge {
    position: absolute;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
    top: 6px;
    right: 6px;
    padding: 1px 4px;
    border-radius: var(--px-radius-4);
    background: var(--px-color-media-veil);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    letter-spacing: var(--px-tracking-wide);
    line-height: 12px;
}

.matrix__star {
    position: absolute;
    display: flex;
    right: 6px;
    bottom: 6px;
    color: var(--px-color-media-ink-3);
    pointer-events: none;
}

.matrix__actions {
    position: absolute;
    display: flex;
    top: 6px;
    right: 6px;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.matrix__tile:hover .matrix__actions {
    opacity: 1;
}

.matrix__tile:hover .matrix__badge {
    opacity: 0;
}

/* 滚动中隐藏文字浮层与动作条：只切 class，不让上千个瓦片重渲染。 */
.matrix--scrolling .matrix__caption,
.matrix--scrolling .matrix__scrim,
.matrix--scrolling .matrix__actions {
    opacity: 0;
}

/* 缩放控件：贴在本页右下角，不随内容滚动。 */
.matrix__zoom {
    position: absolute;
    display: flex;
    height: var(--px-control-h-sm);
    align-items: center;
    right: var(--px-space-16);
    bottom: var(--px-space-16);
    gap: 2px;
    padding: 0 2px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
}

.matrix__zoom .matrix__zoom-button {
    display: inline-flex;
    width: 24px;
    height: 24px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-text-2);
    cursor: pointer;
}

.matrix__zoom .matrix__zoom-button:hover {
    background: transparent;
    color: var(--px-color-text-1);
}

.matrix__zoom-value {
    min-width: 44px;
    padding: 0 4px;
    border: 0;
    background: transparent;
    color: var(--px-color-text-2);
    font-family: var(--px-font-family);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    cursor: pointer;
}

.matrix__zoom-value:hover {
    color: var(--px-color-text-1);
}

.matrix__footer {
    position: absolute;
    display: flex;
    right: 0;
    left: 0;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    color: var(--px-color-text-3);
}

.matrix__footer-text {
    font-size: var(--px-font-size-12);
}

.matrix__filling {
    position: sticky;
    display: flex;
    width: fit-content;
    align-items: center;
    bottom: var(--px-space-12);
    gap: var(--px-space-8);
    margin-inline: auto;
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    color: var(--px-color-text-2);
    pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
    .matrix__select,
    .matrix__actions {
        transition: none;
    }
}
</style>
