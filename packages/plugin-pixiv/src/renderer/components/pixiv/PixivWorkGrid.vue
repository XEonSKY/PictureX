<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PixivWorkCard from './PixivWorkCard.vue'
import type { PixivCardItem } from './pixiv-card'
import {
    buildPixivMasonry,
    resolvePixivGridMetrics,
    resolvePixivMasonryMetrics,
} from './pixiv-masonry'
import type { AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { useRovingFocus } from '@picturex/renderer/lib/asset-grid/roving-focus'
import { resolvePixivFixedGridWindow } from '../../lib/pixiv-virtual/grid-window'
import {
    orderPixivMasonryTiles,
    visiblePixivMasonryTiles,
} from '../../lib/pixiv-virtual/masonry-window'
import {
    pixivMasonryOverscan,
    pixivWorkGridOverscanRows,
    pixivWorkListGap,
    pixivWorkListRowHeight,
    resolvePixivWorkCardRowHeight,
} from '../../lib/pixiv-virtual/work-grid-window'

/**
 * 作品网格：三种布局与卡片映射集中在这里，各列表页只喂数据。
 *
 * 矩阵与列表沿用普通流式排布；瀑布流与图库同一套读法——只保留图片、按真实宽高比落位，
 * 悬停才浮出标题与作者。浏览器自带的 CSS 多列会在内容变化时重新均衡列，
 * 翻页时已渲染的卡片会跳列；这里按容器宽度算列数、把卡片放进最短列，
 * 追加新页只在列尾长出卡片，既有卡片的位置永远不变。
 */
const props = withDefaults(
    defineProps<{
        /** 卡片数据 */
        items: PixivCardItem[]
        /** 当前布局 */
        layout: AssetLayout
        /** 是否显示多选复选框 */
        selectable?: boolean
        /** 已选中的作品号 */
        selectedIds?: string[]
        /** 是否显示右上角快捷收藏/下载 */
        quickActions?: boolean
        /** 快捷动作是否提供下载 */
        canDownload?: boolean
        /** 是否启用方向键漫游焦点 */
        roving?: boolean
        /** 滚动容器当前滚动偏移（px），由列表宿主传入 */
        scrollTop?: number
        /** 滚动容器可视区高度（px），由列表宿主传入 */
        viewportHeight?: number
        /** 滚动容器节点，用于把滚动偏移换算到网格顶部 */
        scrollElement?: HTMLElement | null
        /** 是否启用几何虚拟滚动；独立使用时保持全量渲染 */
        virtual?: boolean
    }>(),
    {
        selectable: false,
        selectedIds: () => [],
        quickActions: false,
        canDownload: true,
        roving: false,
        scrollTop: 0,
        viewportHeight: 0,
        scrollElement: null,
        virtual: false,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击卡片 */
    select: [item: PixivCardItem]
    /** 切换选中状态 */
    'toggle-select': [item: PixivCardItem, shiftKey: boolean]
    /** 快捷收藏/取消收藏 */
    bookmark: [item: PixivCardItem]
    /** 快捷下载 */
    download: [item: PixivCardItem]
    /** Ctrl+A：全选已加载 */
    'select-all': []
}>()

/**
 * 转发勾选事件（带 Shift 状态）。
 *
 * @param item 卡片
 * @param shiftKey 是否按住 Shift
 * @returns 无
 */
function onToggleSelect(item: PixivCardItem, shiftKey: boolean): void {
    emit('toggle-select', item, shiftKey)
}

/** 网格根节点，用来按实际宽度换算列数。 */
const rootRef = ref<HTMLElement | null>(null)

/** 方向键导航的列数：列表是单列，矩阵与瀑布流都直接取几何模块算出的列数。 */
const gridColumns = computed<number>(() => {
    if (props.layout === 'list') {
        return 1
    }
    return props.layout === 'masonry'
        ? Math.max(1, metrics.value.columns)
        : Math.max(1, matrix.value.columns)
})

/** 漫游焦点：整卡可聚焦，方向键在卡片间移动，Enter 打开、空格勾选。 */
const { focusIndex, onKeydown } = useRovingFocus({
    items: () => props.items.map((item) => ({ id: item.illustId })),
    columns: () => gridColumns.value,
    onOpen: (index) => {
        const item = props.items[index]
        if (item) {
            emit('select', item)
        }
    },
    onToggle: (index) => {
        const item = props.items[index]
        if (item) {
            onToggleSelect(item, false)
        }
    },
    onSelectAll: () => emit('select-all'),
})

/** 网格可用宽度。 */
const availableWidth = ref(0)

/** 瀑布流几何参数：列数只跟容器宽度有关，参数可整体注入。 */
const metrics = computed(() => resolvePixivMasonryMetrics(availableWidth.value))

/** 矩阵几何参数：列数、间距与圆角复用资产矩阵的同一套计算。 */
const matrix = computed(() => resolvePixivGridMetrics(availableWidth.value))

/** 瀑布流瓦片与画布高度。 */
const masonry = computed(() => buildPixivMasonry(props.items, metrics.value))

/** 是否启用几何虚拟滚动：只有列表宿主传入滚动几何时才裁剪窗口。 */
const virtualEnabled = computed<boolean>(() => props.virtual)

/** 网格顶部相对滚动容器内容顶部的距离（px）。 */
const gridOffset = ref(0)

/** 换算到网格内部的滚动偏移；页头仍可见时按 0 处理。 */
const effectiveScrollTop = computed<number>(() => Math.max(0, props.scrollTop - gridOffset.value))

/** 矩阵/列表布局的固定行高：列表用常量，网格按卡片宽度估算。 */
const fixedRowHeight = computed<number>(() =>
    props.layout === 'list'
        ? pixivWorkListRowHeight
        : resolvePixivWorkCardRowHeight(matrix.value.tile),
)

/** 矩阵/列表布局的行间距。 */
const fixedRowGap = computed<number>(() =>
    props.layout === 'list' ? pixivWorkListGap : matrix.value.gap,
)

/** 矩阵/列表布局的可见窗口：只渲染可见行与上下 overscan 行。 */
const fixedWindow = computed(() =>
    resolvePixivFixedGridWindow({
        scrollTop: effectiveScrollTop.value,
        viewportHeight: props.viewportHeight,
        count: props.items.length,
        columns: gridColumns.value,
        rowHeight: fixedRowHeight.value,
        gap: fixedRowGap.value,
        overscanRows: pixivWorkGridOverscanRows,
    }),
)

/** 矩阵/列表布局当前要渲染的条目；index 保留其在完整列表中的下标。 */
const visibleEntries = computed<{ item: PixivCardItem; index: number }[]>(() => {
    if (!virtualEnabled.value) {
        return props.items.map((item, index) => ({ item, index }))
    }
    const { startIndex, endIndex } = fixedWindow.value
    const entries: { item: PixivCardItem; index: number }[] = []
    for (let absolute = startIndex; absolute < endIndex; absolute += 1) {
        const item = props.items[absolute]
        if (item) {
            entries.push({ item, index: absolute })
        }
    }
    return entries
})

/** 按纵坐标排好序的瀑布流瓦片，滚动帧内可按 y 二分裁剪。 */
const orderedMasonryTiles = computed(() => orderPixivMasonryTiles(masonry.value.tiles))

/** 瀑布流瓦片下标索引，用于把漫游焦点滚到尚未渲染的瓦片。 */
const masonryTileByIndex = computed(
    () => new Map(orderedMasonryTiles.value.map((tile) => [tile.index, tile])),
)

/** 当前可见的瀑布流瓦片：画布高度与瓦片坐标保持全量几何。 */
const visibleMasonryTiles = computed(() => {
    if (!virtualEnabled.value) {
        return masonry.value.tiles
    }
    return visiblePixivMasonryTiles(
        orderedMasonryTiles.value,
        effectiveScrollTop.value,
        props.viewportHeight,
        pixivMasonryOverscan,
    )
})

/** 矩阵/列表当前的 Tab 停靠下标：焦点不在窗口内时退回窗口第一项。 */
const fixedTabStopIndex = computed<number>(() => {
    if (!virtualEnabled.value) {
        return focusIndex.value
    }
    const { startIndex, endIndex } = fixedWindow.value
    if (focusIndex.value >= startIndex && focusIndex.value < endIndex) {
        return focusIndex.value
    }
    return startIndex < endIndex ? startIndex : -1
})

/** 瀑布流当前的 Tab 停靠下标：焦点不在可见瓦片内时退回最靠上的一张。 */
const masonryTabStopIndex = computed<number>(() => {
    const focused = focusIndex.value
    if (!virtualEnabled.value) {
        return focused
    }
    if (visibleMasonryTiles.value.some((tile) => tile.index === focused)) {
        return focused
    }
    return visibleMasonryTiles.value[0]?.index ?? -1
})

/** 矩阵/列表卡片的固定高度，保证占位行高与真实卡片一致。 */
const fixedCardStyle = computed<Record<string, string>>(() => ({
    height: `${String(fixedRowHeight.value)}px`,
}))

/**
 * 三种布局的几何样式。
 *
 * 矩阵用几何模块算出的列数与固定行高写进内联样式（不再由 CSS 的 auto-fill
 * 决定）；矩阵与列表的上下内边距承担屏外行的占位高度，滚动高度保持完整。
 * 圆角通过 CSS 变量下发，瀑布流与矩阵共用同一个变量名。
 *
 * @returns 内联样式对象
 */
const gridStyle = computed<Record<string, string>>((): Record<string, string> => {
    const padding = virtualEnabled.value
        ? {
              paddingTop: `${String(fixedWindow.value.paddingTop)}px`,
              paddingBottom: `${String(fixedWindow.value.paddingBottom)}px`,
          }
        : { paddingTop: '0px', paddingBottom: '0px' }
    if (props.layout === 'grid') {
        return {
            ...padding,
            gridTemplateColumns: `repeat(${String(matrix.value.columns)}, minmax(0, 1fr))`,
            ...(virtualEnabled.value ? { gridAutoRows: `${String(fixedRowHeight.value)}px` } : {}),
            gap: `${String(matrix.value.gap)}px`,
            '--work-card-radius': `${String(matrix.value.radius)}px`,
        }
    }
    if (props.layout === 'masonry') {
        return { '--work-card-radius': `${String(metrics.value.radius)}px` }
    }
    return {
        ...padding,
        gap: `${String(pixivWorkListGap)}px`,
    }
})

/**
 * 判断某张卡是否被选中。
 *
 * @param item 卡片数据
 * @returns 选中时为 true
 */
function isSelected(item: PixivCardItem): boolean {
    return props.selectedIds.includes(item.illustId)
}

/**
 * 测量网格顶部相对滚动容器内容顶部的距离。
 *
 * 窗口计算需要把宿主的 scrollTop 换算到网格内部；只在挂载、尺寸变化与
 * 布局/数据变化时测量，滚动帧内不读取布局。
 *
 * @returns 无
 */
function measureGridOffset(): void {
    const root = rootRef.value
    const scroller = props.scrollElement
    if (!root || !scroller) {
        gridOffset.value = 0
        return
    }
    const rootRect = root.getBoundingClientRect()
    const scrollerRect = scroller.getBoundingClientRect()
    gridOffset.value = Math.max(0, rootRect.top - scrollerRect.top + scroller.scrollTop)
}

/** 待恢复的漫游焦点下标。 */
let pendingFocusIndex: number | null = null
/** 待恢复焦点的动画帧。 */
let pendingFocusFrame: number | null = null
/** 待恢复焦点已重试的帧数。 */
let pendingFocusAttempts = 0

/** 焦点恢复最多重试的帧数：等待滚动帧把目标行渲染出来。 */
const maxFocusAttempts = 30

/**
 * 在后续帧里等待目标卡片渲染出来再交还焦点。
 *
 * 方向键跳到尚未渲染的位置时，窗口需要先随滚动更新；这里逐帧重试，
 * 避免焦点停留在已被移出 DOM 的卡片上。
 *
 * @returns 无
 */
function tryRestoreFocus(): void {
    pendingFocusFrame = null
    const root = rootRef.value
    const index = pendingFocusIndex
    if (root === null || index === null) {
        pendingFocusIndex = null
        return
    }
    const tile = root.querySelector<HTMLElement>(`[data-grid-index="${String(index)}"]`)
    if (tile) {
        pendingFocusIndex = null
        if (document.activeElement !== tile) {
            tile.focus({ preventScroll: true })
        }
        return
    }
    pendingFocusAttempts += 1
    if (pendingFocusAttempts >= maxFocusAttempts) {
        pendingFocusIndex = null
        return
    }
    pendingFocusFrame = requestAnimationFrame(tryRestoreFocus)
}

/**
 * 把漫游焦点滚进可视区：尚未渲染的卡片也能按全量几何算出目标位置。
 *
 * @param index 目标卡片在完整列表中的下标
 * @returns 无
 */
function scrollFocusIntoView(index: number): void {
    const scroller = props.scrollElement
    if (!scroller) {
        return
    }
    let top = 0
    let height = 0
    if (props.layout === 'masonry') {
        const tile = masonryTileByIndex.value.get(index)
        if (!tile) {
            return
        }
        top = gridOffset.value + tile.y
        height = tile.height
    } else {
        const row = Math.floor(index / Math.max(1, gridColumns.value))
        top = gridOffset.value + row * (fixedRowHeight.value + fixedRowGap.value)
        height = fixedRowHeight.value
    }
    const viewTop = scroller.scrollTop
    const viewBottom = viewTop + scroller.clientHeight
    if (top < viewTop) {
        scroller.scrollTop = Math.max(0, top - 8)
    } else if (top + height > viewBottom) {
        scroller.scrollTop = top + height - scroller.clientHeight + 8
    }
}

// 键盘移动焦点时主动把目标滚进视口；目标行渲染完成后再交还焦点。
watch(focusIndex, (index) => {
    if (!props.roving) {
        return
    }
    const root = rootRef.value
    const active = document.activeElement
    if (!root || active === null || !root.contains(active)) {
        return
    }
    scrollFocusIntoView(index)
    pendingFocusIndex = index
    pendingFocusAttempts = 0
    if (pendingFocusFrame === null) {
        pendingFocusFrame = requestAnimationFrame(tryRestoreFocus)
    }
})

/** 列数只跟容器宽度有关，用 ResizeObserver 一处更新，滚动帧内不读布局。 */
let observer: ResizeObserver | null = null

onMounted(() => {
    const node = rootRef.value
    if (node) {
        availableWidth.value = node.clientWidth
    }
    measureGridOffset()
    if (!node || typeof ResizeObserver !== 'function') {
        return
    }
    observer = new ResizeObserver(() => {
        availableWidth.value = node.clientWidth
        measureGridOffset()
    })
    observer.observe(node)
    if (props.scrollElement) {
        observer.observe(props.scrollElement)
    }
})

// 滚动容器换绑或列表/布局变化后重新测量顶部偏移，保证滚动映射不漂移。
watch(
    [() => props.scrollElement, () => props.layout, () => props.items.length],
    () => {
        void nextTick(measureGridOffset)
    },
    { flush: 'post' },
)

// 滚动容器晚于网格挂载时补挂观察器。
watch(
    () => props.scrollElement,
    (element, previous) => {
        if (!observer) {
            return
        }
        if (previous) {
            observer.unobserve(previous)
        }
        if (element) {
            observer.observe(element)
        }
    },
)

onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
    pendingFocusIndex = null
    if (pendingFocusFrame !== null) {
        cancelAnimationFrame(pendingFocusFrame)
        pendingFocusFrame = null
    }
})
</script>

<template>
    <div
        ref="rootRef"
        class="work-grid"
        :class="`work-grid--${props.layout}`"
        :style="gridStyle"
        data-asset-scroller
        @keydown="props.roving ? onKeydown : undefined"
    >
        <div
            v-if="props.layout === 'masonry'"
            class="work-grid__canvas"
            :style="{ height: `${String(masonry.height)}px` }"
        >
            <div
                v-for="tile in visibleMasonryTiles"
                :key="tile.item.illustId"
                class="work-grid__tile"
                :style="{
                    width: `${String(tile.width)}px`,
                    height: `${String(tile.height)}px`,
                    transform: `translate3d(${String(tile.x)}px, ${String(tile.y)}px, 0)`,
                }"
            >
                <PixivWorkCard
                    :item="tile.item"
                    layout="masonry"
                    :selectable="props.selectable"
                    :selected="isSelected(tile.item)"
                    :quick-actions="props.quickActions"
                    :can-download="props.canDownload"
                    :focusable="props.roving"
                    :focused="masonryTabStopIndex === tile.index"
                    :grid-index="tile.index"
                    @focused="focusIndex = tile.index"
                    @select="emit('select', $event)"
                    @toggle-select="onToggleSelect"
                    @bookmark="emit('bookmark', $event)"
                    @download="emit('download', $event)"
                />
            </div>
        </div>
        <template v-else>
            <PixivWorkCard
                v-for="entry in visibleEntries"
                :key="entry.item.illustId"
                :item="entry.item"
                :layout="props.layout"
                :selectable="props.selectable"
                :selected="isSelected(entry.item)"
                :quick-actions="props.quickActions"
                :can-download="props.canDownload"
                :focusable="props.roving"
                :focused="fixedTabStopIndex === entry.index"
                :grid-index="entry.index"
                :style="virtualEnabled ? fixedCardStyle : undefined"
                @focused="focusIndex = entry.index"
                @select="emit('select', $event)"
                @toggle-select="onToggleSelect"
                @bookmark="emit('bookmark', $event)"
                @download="emit('download', $event)"
            />
        </template>
    </div>
</template>

<style scoped>
/* 列数与间距由几何模块写到内联样式：CSS 不再保留第二套固定值。 */
.work-grid--grid {
    display: grid;
    min-width: 0;
}

/* 瀑布流用绝对定位的画布：列宽固定、卡片按最短列落位，追加新页不重排既有卡片。 */
.work-grid--masonry {
    position: relative;
    display: block;
    width: 100%;
}

.work-grid__canvas {
    position: relative;
    width: 100%;
}

.work-grid__tile {
    /* 矩阵/瀑布流瓦片同样按浏览器窗口化，屏外只保留占位尺寸。 */
    content-visibility: auto;
    contain-intrinsic-size: auto 260px;
    position: absolute;
    top: 0;
    left: 0;
    contain: layout paint style;
}

.work-grid--list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}
</style>
