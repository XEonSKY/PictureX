<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import PixivWorkCard from './PixivWorkCard.vue'
import type { PixivCardItem } from './pixiv-card'
import {
    buildPixivMasonry,
    resolvePixivGridMetrics,
    resolvePixivMasonryMetrics,
} from './pixiv-masonry'
import type { AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { useRovingFocus } from '@picturex/renderer/lib/asset-grid/roving-focus'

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
    }>(),
    {
        selectable: false,
        selectedIds: () => [],
        quickActions: false,
        canDownload: true,
        roving: false,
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

/**
 * 三种布局的几何样式。
 *
 * 矩阵用几何模块算出的列数与间距写进内联样式（不再由 CSS 的 auto-fill 决定）；
 * 圆角通过 CSS 变量下发，瀑布流与矩阵共用同一个变量名。
 *
 * @returns 内联样式对象
 */
const gridStyle = computed<Record<string, string>>((): Record<string, string> => {
    if (props.layout === 'grid') {
        return {
            gridTemplateColumns: `repeat(${String(matrix.value.columns)}, minmax(0, 1fr))`,
            gap: `${String(matrix.value.gap)}px`,
            '--work-card-radius': `${String(matrix.value.radius)}px`,
        }
    }
    if (props.layout === 'masonry') {
        return { '--work-card-radius': `${String(metrics.value.radius)}px` }
    }
    return {}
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

/** 列数只跟容器宽度有关，用 ResizeObserver 一处更新，滚动帧内不读布局。 */
let observer: ResizeObserver | null = null

onMounted(() => {
    const node = rootRef.value
    if (node) {
        availableWidth.value = node.clientWidth
    }
    if (!node || typeof ResizeObserver !== 'function') {
        return
    }
    observer = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (entry) {
            availableWidth.value = entry.contentRect.width
        }
    })
    observer.observe(node)
})

onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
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
                v-for="tile in masonry.tiles"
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
                    :focused="focusIndex === tile.index"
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
                v-for="(item, index) in props.items"
                :key="item.illustId"
                :item="item"
                :layout="props.layout"
                :selectable="props.selectable"
                :selected="isSelected(item)"
                :quick-actions="props.quickActions"
                :can-download="props.canDownload"
                :focusable="props.roving"
                :focused="focusIndex === index"
                :grid-index="index"
                @focused="focusIndex = index"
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
