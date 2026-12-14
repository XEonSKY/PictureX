<script setup lang="ts">
import { computed } from 'vue'
import type { AssetSummary } from '@picturex/contracts'
import type { AssetLayout } from '../../lib/asset-layout'
import AssetCollection from './AssetCollection.vue'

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

/** 透传给统一资产集合的属性；布局由 AssetCollection 内部切换。 */
const innerProps = computed(() => ({
    items: props.items,
    layout: props.layout,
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
    <AssetCollection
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
