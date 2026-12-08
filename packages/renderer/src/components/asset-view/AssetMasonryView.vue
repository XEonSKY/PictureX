<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { PxIcon, PxSpin } from '@xeonsky/app-ui'
import type { AssetSummary } from '@picturex/contracts'
import { matchedAssetBadges } from '../../lib/plugin-registry'
import { useAssetScroll } from '../../lib/asset-grid/use-asset-scroll'
import { useAssetSelection } from '../../lib/asset-grid/use-asset-selection'
import { useRovingFocus } from '../../lib/asset-grid/roving-focus'
import { useThumbLod } from '../../lib/asset-grid/use-thumb-lod'
import {
    buildMasonryGeometry,
    masonryContentHeight,
    masonryVisibleTiles,
    resolveMasonryMetrics,
} from '../../lib/asset-grid/masonry-geometry'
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

/** 瀑布流几何参数。 */
const metrics = computed(() =>
    resolveMasonryMetrics({
        viewportWidth: viewportWidth.value,
        gutter: gutter.value,
    }),
)

/** 只从窗口顶部开始的瓦片几何，用于估算窗口之前的滚动高度。 */
const baseGeometry = computed(() => buildMasonryGeometry(props.items, metrics.value, gutter.value))

/** 窗口之前的估算高度：按平均瓦片高度换算出跳过的行数。 */
const topOffset = computed(() =>
    Math.round((startIndex.value * baseGeometry.value.averageHeight) / metrics.value.columns),
)

/** 全部已加载瓦片的几何（含窗口之前的偏移）。 */
const geometry = computed(() =>
    buildMasonryGeometry(props.items, metrics.value, gutter.value, topOffset.value),
)

const { onScroll, scrolling, beyondLoaded, resizing } = useAssetScroll({
    scroller,
    viewportWidth,
    viewportHeight,
    scrollTop,
    gutter,
    items: () => props.items,
    layout: () => 'masonry',
    hasMore: () => props.hasMore,
    loadingMore: () => props.loadingMore,
    loadedHeight: () => geometry.value.loadedHeight,
    onLoadMore: () => emit('load-more'),
    startIndex: () => startIndex.value,
    windowTop: () => topOffset.value,
    windowBottom: () => geometry.value.loadedHeight,
    seekTarget: (offsetTop) => {
        const average = baseGeometry.value.averageHeight
        if (average <= 0 || totalCount.value <= 0) {
            return null
        }
        const index = Math.round((offsetTop * metrics.value.columns) / average)
        return Math.min(totalCount.value - 1, Math.max(0, index))
    },
    onSeek: (index) => emit('seek', index),
})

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
    masonryContentHeight({
        loadedHeight: geometry.value.loadedHeight,
        averageHeight: geometry.value.averageHeight,
        columns: metrics.value.columns,
        remaining: totalCount.value - (startIndex.value + props.items.length),
    }),
)

/** 上下缓冲：拖动窗口时归零，只渲染真正可见的瓦片。 */
const overscan = computed(() => {
    if (resizing.value) {
        return 0
    }
    return Math.max(240, Math.min(640, Math.round(metrics.value.columnWidth)))
})

/** 可见瓦片。 */
const visibleTiles = computed(() =>
    masonryVisibleTiles(
        geometry.value.orderedTiles,
        scrollTop.value,
        viewportHeight.value,
        overscan.value,
        true,
    ),
)

/** 严格清晰度：缩略图档位不得小于显示像素。 */
const { strictThumbnails } = usePreferences()

/** 追踪设备像素比。 */
const devicePixelRatio = useDevicePixelRatio()

/**
 * 档位基准宽度：列宽变化只在停手后提交，拖动窗口期间沿用上一档。
 */
const tierWidth = ref(0)

/** 档位基准的提交计时器。 */
let tierTimer: number | null = null

// 列宽变化只在停手后提交一档：拖动窗口时每帧换档会让整屏图片反复重新解码。
watch(
    () => metrics.value.columnWidth,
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

onBeforeUnmount(() => {
    if (tierTimer !== null) {
        window.clearTimeout(tierTimer)
        tierTimer = null
    }
})

/** 同屏瓦片过多时关闭骨架呼吸。 */
const denseTiles = computed(() => visibleTiles.value.length > 120)

/** 是否显示加载中的浮动提示。 */
const showFilling = computed(
    () => props.hasMore && (props.loadingMore || beyondLoaded.value) && props.items.length > 0,
)

const { srcFor, upgradeTick } = useThumbLod({
    layout: () => 'masonry',
    albumId: () => props.albumId,
    tileWidth: () => (tierWidth.value > 0 ? tierWidth.value : metrics.value.columnWidth),
    forceTiny: () => false,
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
</script>

<template>
    <div
        ref="scroller"
        v-px-scrollbar
        class="masonry"
        data-asset-scroller
        :class="{ 'masonry--scrolling': scrolling }"
        @keydown="onGridKeydown"
        @scroll.passive="onScroll"
    >
        <div
            class="masonry__canvas"
            :style="{
                height: `${String(contentHeight)}px`,
                '--masonry-radius': `${String(metrics.radius)}px`,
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
                    props.thumbRevision,
                    upgradeTick,
                    tierWidth,
                    devicePixelRatio,
                    props.trash,
                    focusIndex === entry.index,
                ]"
                class="masonry__tile"
                :class="{ 'masonry__tile--selected': isSelected(entry.item.id) }"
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
                @keydown.space.prevent="emit('open', entry.index)"
                @contextmenu.prevent="onContextMenu($event, entry.item)"
            >
                <AssetThumb :src="srcFor(entry.item)" :animate="!denseTiles" />
                <span class="masonry__scrim" aria-hidden="true" />
                <span class="masonry__caption">
                    <span class="masonry__name">{{ entry.item.filename }}</span>
                    <span class="masonry__dims px-numeric">
                        {{ entry.item.width }} &times; {{ entry.item.height }}
                    </span>
                </span>
                <button
                    type="button"
                    class="masonry__select"
                    :class="{ 'masonry__select--checked': isSelected(entry.item.id) }"
                    :aria-label="
                        isSelected(entry.item.id) ? t('asset.deselect') : t('asset.select')
                    "
                    :aria-pressed="isSelected(entry.item.id)"
                    @click.stop="toggleSelect(entry.index, entry.item.id, $event)"
                >
                    <svg
                        v-if="isSelected(entry.item.id)"
                        class="masonry__check"
                        viewBox="0 0 16 16"
                        aria-hidden="true"
                    >
                        <path
                            d="M3 8.5 6.5 12 13 4.5"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                        />
                    </svg>
                </button>
                <span
                    v-for="badge in matchedAssetBadges(entry.item)"
                    :key="badge.key"
                    class="masonry__badge"
                >
                    {{ t(badge.labelKey) }}
                </span>
                <span v-if="entry.item.favorite && !props.trash" class="masonry__star">
                    <PxIcon name="star-filled" :size="12" />
                </span>
                <span class="masonry__actions">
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
                class="masonry__footer"
                :style="{ top: `${String(geometry.loadedHeight)}px` }"
            >
                <PxSpin size="small" />
                <span class="masonry__footer-text">{{ t('common.loading') }}</span>
            </div>
        </div>
        <div v-if="showFilling" class="masonry__filling" aria-hidden="true">
            <PxSpin size="small" />
            <span class="masonry__footer-text">{{ t('common.loading') }}</span>
        </div>
    </div>
</template>

<style scoped>
.masonry {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
}

.masonry__canvas {
    position: relative;
    width: 100%;
}

/* 瀑布流瓦片保留原始比例，圆角略大以贴合「图片流」的观感。 */
.masonry__tile {
    position: absolute;
    top: 0;
    left: 0;
    overflow: hidden;
    border-radius: var(--masonry-radius);
    background: var(--px-color-bg-3);
    cursor: pointer;
    contain: layout paint style;
}

.masonry__tile {
    /* 列数/排序变化时让瓦片滑到新位置；新进场的瓦片只淡入，避免盖掉真实坐标。 */
    transition:
        transform 240ms var(--px-ease-emphasized),
        width 240ms var(--px-ease-emphasized),
        height 240ms var(--px-ease-emphasized);
    animation: masonry-tile-in 180ms var(--px-ease-standard) both;
}

@keyframes masonry-tile-in {
    from {
        opacity: 0;
    }
}

.masonry__tile:hover {
    outline: 1px solid var(--px-color-border-strong);
    outline-offset: -1px;
}

@media (prefers-reduced-motion: reduce) {
    .masonry__tile {
        transition: none;
        animation: none;
    }
}

.masonry__tile--selected {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

.masonry__tile:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

/* 文件名只在悬停时浮出：瀑布流靠画面本身说话，常显文字会压掉图片。 */
.masonry__scrim,
.masonry__caption {
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.masonry__tile:hover .masonry__scrim,
.masonry__tile:hover .masonry__caption {
    opacity: 1;
}

.masonry__scrim {
    position: absolute;
    display: block;
    height: 72px;
    right: 0;
    bottom: 0;
    left: 0;
    background: linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent);
    pointer-events: none;
}

.masonry__caption {
    position: absolute;
    display: flex;
    right: 10px;
    bottom: 8px;
    left: 10px;
    flex-direction: column;
    gap: 2px;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    pointer-events: none;
}

.masonry__name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.masonry__dims {
    color: var(--px-color-media-ink-2);
    font-variant-numeric: tabular-nums;
}

.masonry__select {
    position: absolute;
    display: flex;
    width: 20px;
    height: 20px;
    align-items: center;
    justify-content: center;
    top: 8px;
    left: 8px;
    padding: 0;
    border: 1px solid var(--px-color-media-border-bright);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-veil-flat);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.masonry__tile:hover .masonry__select,
.masonry__select--checked {
    opacity: 1;
}

.masonry__select--checked {
    border-color: var(--px-color-brand);
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
}

.masonry__check {
    width: 12px;
    height: 12px;
}

.masonry__badge {
    position: absolute;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
    top: 8px;
    right: 8px;
    padding: 1px 4px;
    border-radius: var(--px-radius-4);
    background: var(--px-color-media-veil);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    letter-spacing: var(--px-tracking-wide);
    line-height: 12px;
}

.masonry__star {
    position: absolute;
    display: flex;
    right: 8px;
    bottom: 8px;
    color: var(--px-color-media-ink-3);
    pointer-events: none;
}

.masonry__actions {
    position: absolute;
    display: flex;
    top: 8px;
    right: 8px;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.masonry__tile:hover .masonry__actions {
    opacity: 1;
}

.masonry__tile:hover .masonry__badge {
    opacity: 0;
}

/* 滚动中收起悬停浮层，避免合成层反复重绘。 */
.masonry--scrolling .masonry__actions,
.masonry--scrolling .masonry__caption,
.masonry--scrolling .masonry__scrim {
    opacity: 0;
}

.masonry__footer {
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

.masonry__footer-text {
    font-size: var(--px-font-size-12);
}

.masonry__filling {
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
    .masonry__scrim,
    .masonry__caption,
    .masonry__select,
    .masonry__actions {
        transition: none;
    }
}
</style>
