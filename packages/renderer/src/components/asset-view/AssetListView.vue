<script setup lang="ts">
import { computed, ref } from 'vue'
import { PxIcon, PxSpin } from '@xeonsky/app-ui'
import type { AssetSummary } from '@picturex/contracts'
import { matchedAssetBadges } from '../../lib/plugin-registry'
import { useAssetScroll } from '../../lib/asset-grid/use-asset-scroll'
import { useAssetSelection } from '../../lib/asset-grid/use-asset-selection'
import { useRovingFocus } from '../../lib/asset-grid/roving-focus'
import { useThumbLod } from '../../lib/asset-grid/use-thumb-lod'
import { resolveListColumns } from '../../lib/asset-grid/list-columns'
import {
    listContentHeight,
    listRowHeight,
    listRowY,
    listVisibleRange,
} from '../../lib/asset-grid/list-geometry'
import { formatBytes, formatDateTime } from '../../lib/format'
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

/** 列表键盘导航：列表只有一列，上下方向键逐行移动。 */
const { focusIndex, onKeydown: onGridKeydown } = useRovingFocus({
    items: () => props.items,
    columns: () => 1,
    onOpen: (index) => emit('open', index),
    onToggle: (index, id) => toggleSelect(index, id, { shiftKey: false }),
    onSelectAll: () => selectAll(props.items.map((item) => item.id)),
})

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

/** 窗口顶部在画布上的像素位置。 */
const windowTop = computed(() => listRowY(startIndex.value))

/** 窗口底部在画布上的像素位置。 */
const windowBottom = computed(() => listRowY(startIndex.value + props.items.length))

const { onScroll, scrolling, beyondLoaded, resizing } = useAssetScroll({
    scroller,
    viewportWidth,
    viewportHeight,
    scrollTop,
    gutter,
    items: () => props.items,
    layout: () => 'list',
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
        return Math.min(totalCount.value - 1, Math.max(0, Math.floor(offsetTop / listRowHeight)))
    },
    onSeek: (index) => emit('seek', index),
})

/** 行内容可用宽度：滚动条是覆盖式的，不会额外挤占宽度。 */
const available = computed(() => Math.max(0, viewportWidth.value - gutter.value * 2))

/** 列模板与可见性；表头与每一行共用同一份。 */
const columns = computed(() =>
    resolveListColumns(available.value, undefined, { trash: props.trash }),
)

/** 画布高度。 */
const contentHeight = computed(() => listContentHeight(totalCount.value, gutter.value))

/** 窗口（已加载部分）高度，用于分页触发与加载提示定位。 */
const loadedHeight = computed(() => windowBottom.value)

/** 上下缓冲：两行足够，行高固定 48。 */
const overscan = computed(() => (resizing.value ? 0 : 192))

/** 可见行区间，按完整列表的绝对下标计算。 */
const visibleRange = computed(() => {
    const range = listVisibleRange({
        scrollTop: scrollTop.value,
        viewportHeight: viewportHeight.value,
        overscan: overscan.value,
        count: totalCount.value,
    })
    const start = Math.max(range.start, startIndex.value)
    const end = Math.min(range.end, startIndex.value + props.items.length)
    return { start, end }
})

/** 可见行。 */
const visibleRows = computed(() => {
    const rows: { item: AssetSummary; index: number; y: number }[] = []
    for (
        let absolute = visibleRange.value.start;
        absolute < visibleRange.value.end;
        absolute += 1
    ) {
        const index = absolute - startIndex.value
        const item = props.items[index]
        if (!item) {
            continue
        }
        rows.push({ item, index, y: listRowY(absolute) })
    }
    return rows
})

/** 严格清晰度：缩略图档位不得小于显示像素。 */
const { strictThumbnails } = usePreferences()

/** 追踪设备像素比。 */
const devicePixelRatio = useDevicePixelRatio()

const { srcFor, upgradeTick } = useThumbLod({
    layout: () => 'list',
    albumId: () => props.albumId,
    // 列表缩略图固定 36px：无论屏幕倍率如何都用 64 档，足够了。
    tileWidth: () => 36,
    forceTiny: () => !strictThumbnails.value,
    strict: () => strictThumbnails.value,
    revision: () => props.thumbRevision,
    visible: () =>
        visibleRows.value.map((row) => ({
            item: row.item,
            index: row.index,
            x: 0,
            y: row.y,
            width: 36,
            height: 36,
        })),
    scrollTop,
    viewportHeight,
    scrolling,
    resizing,
    devicePixelRatio,
    onWarmed: () => emit('thumbs-warmed'),
})

/**
 * 格式化时间。
 *
 * @param value 毫秒时间戳
 * @returns 本地化日期或占位横线
 */
function formatDate(value: number | null | undefined): string {
    return formatDateTime(value, { dateStyle: 'short', timeStyle: 'short' })
}

/**
 * 格式化文件大小。
 *
 * @param value 字节数
 * @returns 可读大小或占位横线
 */
function formatSize(value: number | undefined): string {
    return value === undefined || value <= 0 ? '—' : formatBytes(value)
}

/** 是否显示加载中的浮动提示。 */
const showFilling = computed(
    () => props.hasMore && (props.loadingMore || beyondLoaded.value) && props.items.length > 0,
)

/**
 * 转发行的右键菜单。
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
    <div class="list">
        <div class="list__head">
            <div
                class="list__head-row"
                :style="{
                    gridTemplateColumns: columns.template,
                    columnGap: `${String(columns.gap)}px`,
                    marginInlineStart: `${String(gutter)}px`,
                    width: `${String(available)}px`,
                }"
                role="row"
            >
                <span aria-hidden="true" />
                <span aria-hidden="true" />
                <span class="list__head-cell" role="columnheader">{{ t('list.header.name') }}</span>
                <span v-if="columns.showSize" class="list__head-cell" role="columnheader">
                    {{ t('list.header.size') }}
                </span>
                <span v-if="columns.showType" class="list__head-cell" role="columnheader">
                    {{ t('list.header.type') }}
                </span>
                <span class="list__head-cell" role="columnheader">
                    {{ t('list.header.dimensions') }}
                </span>
                <span v-if="columns.showTaken" class="list__head-cell" role="columnheader">
                    {{ props.trash ? t('list.header.deleted') : t('list.header.taken') }}
                </span>
                <span v-if="columns.showAdded" class="list__head-cell" role="columnheader">
                    {{ t('list.header.added') }}
                </span>
                <span
                    v-if="columns.showFavorite"
                    class="list__head-cell list__head-cell--center"
                    role="columnheader"
                >
                    {{ t('list.header.favorite') }}
                </span>
                <span v-if="columns.showActions" aria-hidden="true" />
            </div>
        </div>

        <div
            ref="scroller"
            v-px-scrollbar
            class="list__body"
            data-asset-scroller
            @keydown="onGridKeydown"
            @scroll.passive="onScroll"
        >
            <div class="list__canvas" :style="{ height: `${String(contentHeight)}px` }">
                <div
                    v-for="row in visibleRows"
                    :key="row.item.id"
                    v-memo="[
                        row.index,
                        row.y,
                        isSelected(row.item.id),
                        row.item.favorite,
                        row.item.filename,
                        columns.template,
                        row.item.width,
                        row.item.height,
                        upgradeTick,
                        props.thumbRevision,
                        props.trash,
                        focusIndex === row.index,
                    ]"
                    class="list__row"
                    :class="{ 'list__row--selected': isSelected(row.item.id) }"
                    :style="{
                        width: `${String(available)}px`,
                        height: `${String(listRowHeight)}px`,
                        transform: `translate3d(${String(gutter)}px, ${String(row.y)}px, 0)`,
                        gridTemplateColumns: columns.template,
                        columnGap: `${String(columns.gap)}px`,
                    }"
                    role="row"
                    :data-grid-index="row.index"
                    :tabindex="focusIndex === row.index ? 0 : -1"
                    :aria-selected="isSelected(row.item.id)"
                    @focus="focusIndex = row.index"
                    @click="emit('open', row.index)"
                    @contextmenu.prevent="onContextMenu($event, row.item)"
                >
                    <span class="list__cell list__cell--check">
                        <button
                            type="button"
                            class="list__select"
                            :class="{ 'list__select--checked': isSelected(row.item.id) }"
                            :aria-label="
                                isSelected(row.item.id) ? t('asset.deselect') : t('asset.select')
                            "
                            :aria-pressed="isSelected(row.item.id)"
                            @click.stop="toggleSelect(row.index, row.item.id, $event)"
                        >
                            <svg
                                v-if="isSelected(row.item.id)"
                                class="list__check"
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
                    </span>
                    <span class="list__cell list__cell--thumb">
                        <AssetThumb :src="srcFor(row.item)" contain />
                    </span>
                    <span class="list__cell list__cell--name" :title="row.item.filename">
                        {{ row.item.filename || '#' + row.item.seq.toString(16).padStart(8, '0') }}
                        <span
                            v-for="badge in matchedAssetBadges(row.item)"
                            :key="badge.key"
                            class="list__badge"
                        >
                            {{ t(badge.labelKey) }}
                        </span>
                    </span>
                    <span v-if="columns.showSize" class="list__cell list__cell--num">
                        {{ formatSize(row.item.size) }}
                    </span>
                    <span v-if="columns.showType" class="list__cell">
                        {{ t(row.item.kind === 'video' ? 'list.type.video' : 'list.type.image') }}
                    </span>
                    <span class="list__cell list__cell--num">
                        {{ row.item.width }} &times; {{ row.item.height }}
                    </span>
                    <span v-if="columns.showTaken" class="list__cell">
                        {{
                            formatDate(
                                (props.trash ? row.item.deletedAt : row.item.takenAt) ?? null,
                            )
                        }}
                    </span>
                    <span v-if="columns.showAdded" class="list__cell">
                        {{ formatDate(row.item.addedAt) }}
                    </span>
                    <span
                        v-if="columns.showFavorite"
                        class="list__cell list__cell--center"
                        aria-hidden="true"
                    >
                        <PxIcon
                            v-if="row.item.favorite && !props.trash"
                            name="star-filled"
                            :size="12"
                        />
                    </span>
                    <span
                        v-if="columns.showActions"
                        class="list__cell list__cell--actions"
                        :class="{ 'list__cell--actions-always': props.trash }"
                    >
                        <AssetTileActions
                            :item="row.item"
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
                    class="list__footer"
                    :style="{ top: `${String(loadedHeight)}px` }"
                >
                    <PxSpin size="small" />
                    <span class="list__footer-text">{{ t('common.loading') }}</span>
                </div>
            </div>
            <div v-if="showFilling" class="list__filling" aria-hidden="true">
                <PxSpin size="small" />
                <span class="list__footer-text">{{ t('common.loading') }}</span>
            </div>
        </div>
    </div>
</template>

<style scoped>
/*
 * 详情列表：固定表头 + 单一滚动区。
 * 表头与行共用同一份 grid 模板，且都用「左边距 = gutter、宽度 = available」的绝对口径，
 * 不用 padding 撑——视口宽度是按 8px 量化的，padding 口径会与行差出几个像素，看起来就是错位。
 */
.list {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

.list__head {
    flex: 0 0 auto;
    border-bottom: 1px solid var(--px-color-border-subtle);
    background: var(--px-color-bg-1);
}

.list__head-row {
    display: grid;
    height: var(--px-control-h-sm);
    align-items: center;
    padding-inline: 8px;
}

.list__head-cell {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.list__head-cell--center {
    text-align: center;
}

.list__body {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
}

.list__canvas {
    position: relative;
    width: 100%;
}

/* 行宽与表头内容宽度严格一致：行绝对定位在 left=gutter，宽度=可用宽度。 */
.list__row {
    position: absolute;
    top: 0;
    left: 0;
    display: grid;
    box-sizing: border-box;
    align-items: center;
    padding-inline: 8px;
    border: 1px solid transparent;
    border-radius: var(--px-radius-12);
    cursor: pointer;
    contain: layout paint style;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard);
}

.list__row:hover {
    border-color: var(--px-color-border-subtle);
    background: var(--px-color-bg-1);
}

.list__row--selected {
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
}

.list__row--selected:hover {
    background: color-mix(in srgb, var(--px-color-brand) 16%, transparent);
}

.list__row:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

.list__cell {
    display: flex;
    min-width: 0;
    align-items: center;
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.list__cell--check {
    justify-content: center;
}

.list__cell--thumb {
    position: relative;
    width: 40px;
    height: 40px;
    overflow: hidden;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-3);
}

.list__cell--name {
    gap: var(--px-space-8);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
}

.list__cell--num {
    font-variant-numeric: tabular-nums;
}

.list__cell--center {
    justify-content: center;
}

.list__cell--actions {
    justify-content: flex-end;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.list__row:hover .list__cell--actions,
.list__row--selected .list__cell--actions,
.list__cell--actions-always {
    opacity: 1;
}

.list__select {
    display: flex;
    width: 18px;
    height: 18px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-text-on-accent);
    cursor: pointer;
}

.list__select--checked {
    border-color: var(--px-color-brand);
    background: var(--px-color-brand);
}

.list__check {
    width: 11px;
    height: 11px;
}

.list__badge {
    padding: 0 4px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-4);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    letter-spacing: var(--px-tracking-wide);
    line-height: 12px;
}

.list__footer {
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

.list__footer-text {
    font-size: var(--px-font-size-12);
}

.list__filling {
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
    .list__cell--actions {
        transition: none;
    }
}
</style>
