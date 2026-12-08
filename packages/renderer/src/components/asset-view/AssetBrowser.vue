<script setup lang="ts">
import { computed } from 'vue'
import type { AssetSummary } from '@picturex/contracts'
import type { AssetLayout } from '../../lib/asset-layout'
import AssetListView from './AssetListView.vue'
import AssetMasonryView from './AssetMasonryView.vue'
import AssetMatrixView from './AssetMatrixView.vue'

const props = withDefaults(
    defineProps<{
        /** 已加载的资产 */
        items: AssetSummary[]
        /** 当前页面：矩阵 / 瀑布流 / 详情列表 */
        layout: AssetLayout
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
        /** 受控选中集合（资产 ID） */
        selectedIds?: string[]
        /** 当前窗口在完整列表中的起始下标 */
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
    purge: [asset: AssetSummary]
    'selection-change': [ids: string[]]
    'context-menu': [payload: { asset: AssetSummary; x: number; y: number }]
    'load-more': []
    'thumbs-warmed': []
    /** 请求直接跳到完整列表的某个下标 */
    seek: [index: number]
}>()

/**
 * 当前页面组件。
 *
 * 三种页面互不相通：各自的几何、样式与瓦片结构都在自己的组件里，
 * 这里只按页面选一个挂载，切换时整块替换，不做任何图片级过渡。
 */
const view = computed(() => {
    if (props.layout === 'masonry') {
        return AssetMasonryView
    }
    if (props.layout === 'list') {
        return AssetListView
    }
    return AssetMatrixView
})

/** 透传给页面的属性；页面标识本身不再往下传，避免落到根节点上。 */
const innerProps = computed(() => ({
    items: props.items,
    trash: props.trash,
    hasMore: props.hasMore,
    loadingMore: props.loadingMore,
    total: props.total,
    thumbRevision: props.thumbRevision,
    albumId: props.albumId,
    selectedIds: props.selectedIds,
    startIndex: props.startIndex,
}))
</script>

<template>
    <component
        :is="view"
        v-bind="innerProps"
        @open="emit('open', $event)"
        @favorite="emit('favorite', $event)"
        @remove="emit('remove', $event)"
        @restore="emit('restore', $event)"
        @purge="emit('purge', $event)"
        @selection-change="emit('selection-change', $event)"
        @context-menu="emit('context-menu', $event)"
        @load-more="emit('load-more')"
        @thumbs-warmed="emit('thumbs-warmed')"
        @seek="emit('seek', $event)"
    />
</template>
