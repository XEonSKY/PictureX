<script setup lang="ts">
import { computed } from 'vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxSelectMark from '../../design-system/components/PxSelectMark.vue'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../../util/asset-layout'
import type { ThumbPriority } from '../../util/thumbnail-lod'
import { formatBytes, formatDateTime } from '../../util/format'
import { t } from '../../util/i18n'
import type { AssetListColumn, ListColumnLayout } from '../../util/asset-grid/list-columns'
import AssetThumb from './AssetThumb.vue'
import AssetTileActions from './AssetTileActions.vue'

/** 统一资产瓦片属性。 */
const props = withDefaults(
    defineProps<{
        /** 资产摘要 */
        item: AssetSummary
        /** 当前布局 */
        layout: AssetLayout
        /** 缩略图地址 */
        src: string | null
        /** 是否选中 */
        selected?: boolean
        /** 是否持有键盘焦点 */
        focused?: boolean
        /** 是否回收站：隐藏收藏并常显操作 */
        trash?: boolean
        /** 列表布局的列可见性 */
        columns?: ListColumnLayout | null
        /** 列表布局的列模板 */
        gridTemplate?: string
        /** 在已加载列表中的下标 */
        index: number
        /** 小尺寸矩阵：隐藏悬停文案与操作，减少 DOM 与合成层 */
        compact?: boolean
        /** 缩略图加载优先级：可见区 high / 近屏 low / 远屏 lazy */
        priority?: ThumbPriority
        /** 快速滚动中暂缓发起新的缩略图请求，停稳后再加载 */
        deferLoad?: boolean
    }>(),
    {
        selected: false,
        focused: false,
        trash: false,
        columns: null,
        gridTemplate: '',
        compact: false,
        priority: 'lazy',
        deferLoad: false,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开资产 */
    open: [index: number]
    /** 切换选中 */
    toggle: [index: number, id: string, event: { shiftKey: boolean }]
    /** 收藏 */
    favorite: [asset: AssetSummary]
    /** 删除 */
    remove: [asset: AssetSummary]
    /** 从回收站恢复 */
    restore: [asset: AssetSummary]
    /** 彻底删除 */
    purge: [asset: AssetSummary]
    /** 右键菜单 */
    'context-menu': [event: MouseEvent, asset: AssetSummary]
    /** 指针按下：供长按选择与框选协同 */
    press: [event: PointerEvent, index: number, id: string]
    /** 缩略图加载失败：携带资产定位，宿主可重取摘要换新签名地址 */
    'thumb-resign': [albumId: number, seq: number, src: string]
}>()

/** 是否列表布局。 */
const isList = computed(() => props.layout === 'list')

/** 当前可渲染的列表列；网格与瀑布流为空。 */
const listColumns = computed<AssetListColumn[]>(() => props.columns?.columns ?? [])

/** 列表里的类型文案。 */
const kindLabel = computed(() =>
    t(props.item.kind === 'video' ? 'list.type.video' : 'list.type.image'),
)

/** 列表里的时间：回收站看删除时间，其余看拍摄时间。 */
const primaryTime = computed(() =>
    formatDateTime((props.trash ? props.item.deletedAt : props.item.takenAt) ?? null),
)

/**
 * 列表单元格的对齐与角色样式。
 *
 * @param column 列定义
 * @returns 样式类映射
 */
function cellClass(column: AssetListColumn): Record<string, boolean> {
    return {
        'asset-tile__cell--num': column.align === 'end',
        'asset-tile__cell--center': column.align === 'center',
        'asset-tile__name': column.role === 'name',
    }
}

/**
 * 列表单元格的默认文本。
 *
 * @param column 列定义
 * @returns 单元格文本；未知列返回空串
 */
function cellText(column: AssetListColumn): string {
    switch (column.key) {
        case 'name':
            return props.item.filename
        case 'size':
            return formatBytes(props.item.size)
        case 'type':
            return kindLabel.value
        case 'dimensions':
            return `${String(props.item.width)} × ${String(props.item.height)}`
        case 'taken':
            return primaryTime.value
        case 'added':
            return formatDateTime(props.item.addedAt)
        default:
            return ''
    }
}

/**
 * 列表单元格的原生提示：名称列给出完整文件名。
 *
 * @param column 列定义
 * @returns 提示文本；不需要时为空
 */
function cellTitle(column: AssetListColumn): string | undefined {
    return column.role === 'name' ? props.item.filename : undefined
}

/**
 * 点击卡片：Shift/Ctrl 走选择，普通点击打开。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onCardClick(event: MouseEvent): void {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
        emit('toggle', props.index, props.item.id, { shiftKey: event.shiftKey })
        return
    }
    emit('open', props.index)
}

/**
 * 复选框切换。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onToggle(event: { shiftKey: boolean }): void {
    emit('toggle', props.index, props.item.id, event)
}

/**
 * 转发右键菜单。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onContextMenu(event: MouseEvent): void {
    emit('context-menu', event, props.item)
}

/**
 * 转发指针按下：父组件据此判断长按与框选。
 *
 * @param event 指针事件
 * @returns 无
 */
function onPointerDown(event: PointerEvent): void {
    emit('press', event, props.index, props.item.id)
}
</script>

<template>
    <article
        class="asset-tile"
        :class="[
            `asset-tile--${props.layout}`,
            {
                'asset-tile--selected': props.selected,
                'asset-tile--focused': props.focused,
                'asset-tile--trash': props.trash,
            },
        ]"
        :style="isList ? { gridTemplateColumns: props.gridTemplate } : undefined"
        role="option"
        :aria-selected="props.selected"
        :data-grid-index="props.index"
        :tabindex="props.focused ? 0 : -1"
        @click="onCardClick"
        @pointerdown="onPointerDown"
        @contextmenu.prevent="onContextMenu"
    >
        <template v-if="isList">
            <template v-for="column in listColumns" :key="column.key">
                <span v-if="column.role === 'select'" class="asset-tile__check" @click.stop>
                    <PxSelectMark
                        size="xs"
                        :selected="props.selected"
                        :label="props.selected ? t('asset.deselect') : t('asset.select')"
                        @toggle="onToggle"
                    />
                </span>
                <span
                    v-else-if="column.role === 'thumb'"
                    class="asset-tile__thumb asset-tile__thumb--list"
                >
                    <slot name="cell" :column="column" :item="props.item" :index="props.index">
                        <AssetThumb
                            :src="props.src"
                            contain
                            :album-id="props.item.albumId"
                            :seq="props.item.seq"
                            :priority="props.priority"
                            :defer-load="props.deferLoad"
                            @resign="(albumId, seq, src) => emit('thumb-resign', albumId, seq, src)"
                        />
                        <span class="asset-tile__list-badge">
                            <PxIcon
                                :name="props.item.kind === 'video' ? 'video' : 'picture'"
                                :size="12"
                            />
                        </span>
                    </slot>
                </span>
                <span
                    v-else
                    class="asset-tile__cell"
                    :class="cellClass(column)"
                    :title="cellTitle(column)"
                >
                    <slot name="cell" :column="column" :item="props.item" :index="props.index">
                        <template v-if="column.role === 'icon'">
                            <PxIcon
                                v-if="props.item.favorite && !props.trash"
                                name="star-filled"
                                :size="12"
                            />
                        </template>
                        <template v-else>{{ cellText(column) }}</template>
                    </slot>
                </span>
            </template>
        </template>

        <template v-else>
            <span class="asset-tile__thumb">
                <AssetThumb
                    :src="props.src"
                    :animate="!props.compact"
                    :album-id="props.item.albumId"
                    :seq="props.item.seq"
                    :priority="props.priority"
                    :defer-load="props.deferLoad"
                    @resign="(albumId, seq, src) => emit('thumb-resign', albumId, seq, src)"
                />
            </span>
            <template v-if="!props.compact">
                <span class="asset-tile__scrim" aria-hidden="true" />
                <span class="asset-tile__caption">
                    <span class="asset-tile__caption-name">{{ props.item.filename }}</span>
                    <span class="asset-tile__caption-meta px-numeric">
                        {{ props.item.width }} &times; {{ props.item.height }}
                    </span>
                </span>
            </template>
            <span class="asset-tile__select" @click.stop>
                <PxSelectMark
                    size="sm"
                    :selected="props.selected"
                    :label="props.selected ? t('asset.deselect') : t('asset.select')"
                    @toggle="onToggle"
                />
            </span>
            <template v-if="!props.compact">
                <span v-if="props.item.favorite && !props.trash" class="asset-tile__star">
                    <PxIcon name="star-filled" :size="12" />
                </span>
                <span class="asset-tile__actions" @click.stop>
                    <AssetTileActions
                        :item="props.item"
                        :trash="props.trash"
                        @favorite="emit('favorite', $event)"
                        @remove="emit('remove', $event)"
                        @restore="emit('restore', $event)"
                        @purge="emit('purge', $event)"
                    />
                </span>
            </template>
        </template>
    </article>
</template>

<style scoped>
.asset-tile {
    --tile-radius: var(--px-radius-12);
    position: absolute;
    top: 0;
    left: 0;
    display: flex;
    overflow: hidden;
    border-radius: var(--tile-radius);
    background: var(--px-color-bg-3);
    cursor: pointer;
    contain: layout paint style;
    outline: none;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard),
        transform var(--px-motion-fast) var(--px-ease-standard);
}

/* 矩阵模式按图组处理：4px 圆角，比瀑布流更紧凑。 */
.asset-tile--grid {
    --tile-radius: var(--px-radius-4);
}

.asset-tile::after {
    position: absolute;
    border-radius: inherit;
    content: '';
    pointer-events: none;
    inset: 0;
    box-shadow: inset 0 0 0 1px transparent;
    transition: box-shadow var(--px-motion-fast) var(--px-ease-standard);
}

.asset-tile:hover::after {
    box-shadow: inset 0 0 0 1px var(--px-color-border-strong);
}

.asset-tile--selected::after {
    box-shadow: inset 0 0 0 2px var(--px-color-brand);
}

.asset-tile--focused::after {
    box-shadow: inset 0 0 0 2px var(--px-color-brand);
}

.asset-tile__thumb {
    position: absolute;
    inset: 0;
}

.asset-tile__thumb {
    transition: transform var(--px-motion-base) var(--px-ease-emphasized);
}

.asset-tile--masonry:hover .asset-tile__thumb,
.asset-tile--grid:hover .asset-tile__thumb {
    transform: scale(1.035);
}

.asset-tile__scrim {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    height: 72px;
    background: linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent);
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.asset-tile__caption {
    position: absolute;
    display: flex;
    right: 10px;
    bottom: 8px;
    left: 10px;
    flex-direction: column;
    gap: 2px;
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    opacity: 0;
    pointer-events: none;
    transform: translateY(4px);
    transition:
        opacity var(--px-motion-fast) var(--px-ease-standard),
        transform var(--px-motion-fast) var(--px-ease-emphasized);
}

.asset-tile:hover .asset-tile__scrim,
.asset-tile:hover .asset-tile__caption {
    opacity: 1;
}

.asset-tile:hover .asset-tile__caption {
    transform: translateY(0);
}

.asset-tile__caption-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.asset-tile__caption-meta {
    color: var(--px-color-media-ink-2);
}

.asset-tile__select {
    position: absolute;
    top: 8px;
    left: 8px;
    z-index: 2;
    display: inline-flex;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.asset-tile:hover .asset-tile__select,
.asset-tile--selected .asset-tile__select {
    opacity: 1;
}

.asset-tile__badge {
    padding: 1px 4px;
    border-radius: var(--px-radius-4);
    background: var(--px-color-media-veil);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 12px;
    white-space: nowrap;
}

.asset-tile__badge--float {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 1;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.asset-tile__star {
    position: absolute;
    right: 8px;
    bottom: 8px;
    display: flex;
    color: var(--px-color-media-ink-3);
    pointer-events: none;
}

.asset-tile__actions {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 3;
    display: flex;
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.asset-tile:hover .asset-tile__actions,
.asset-tile:focus-within .asset-tile__actions {
    opacity: 1;
}

/* 键盘聚焦到瓦片内的按钮时保持可见，并给焦点一个清晰轮廓（UI-16）。 */
.asset-tile__actions :focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.asset-tile:hover .asset-tile__badge--float {
    opacity: 0;
}

/* 列表布局：整行是一张卡，缩略图固定 40px，文字列按模板排布。 */
.asset-tile--list {
    box-sizing: border-box;
    display: grid;
    align-items: center;
    padding-inline: 8px;
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    background: transparent;
    column-gap: var(--px-space-12);
}

.asset-tile--list:hover {
    border-color: var(--px-color-border-subtle);
    background: var(--px-color-bg-2);
}

.asset-tile--list.asset-tile--selected {
    border-color: color-mix(in srgb, var(--px-color-brand) 45%, transparent);
    background: color-mix(in srgb, var(--px-color-brand) 8%, transparent);
}

.asset-tile--list::after {
    display: none;
}

.asset-tile--list .asset-tile__thumb {
    position: relative;
    width: 32px;
    height: 32px;
    flex: 0 0 32px;
    overflow: hidden;
    border-radius: var(--px-radius-8);
}

.asset-tile__list-badge {
    position: absolute;
    right: 2px;
    bottom: 2px;
    display: inline-flex;
    padding: 1px;
    border-radius: var(--px-radius-4);
    background: var(--px-color-media-veil);
    color: var(--px-color-media-ink-1);
}

/* 列表选择框热区 28px：由 PxSelectMark 的 xs 档向外扩展，行高保持不变。 */
.asset-tile__check {
    display: inline-flex;
    flex: 0 0 auto;
}

.asset-tile__cell {
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.asset-tile__name {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
    color: var(--px-color-text-1);
}

.asset-tile__name .asset-tile__badge {
    flex: 0 0 auto;
}

.asset-tile__cell--num {
    font-variant-numeric: tabular-nums;
    text-align: end;
}

.asset-tile__cell--center {
    text-align: center;
}

@media (prefers-reduced-motion: reduce) {
    .asset-tile,
    .asset-tile::after,
    .asset-tile__thumb,
    .asset-tile__caption,
    .asset-tile__actions,
    .asset-tile__select {
        transition: none;
    }
}
</style>
