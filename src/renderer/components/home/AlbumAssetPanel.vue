<script setup lang="ts">
import type { AssetSummary } from '../../contracts'
import { PxEmpty } from '../../design-system'
import type { AssetLayout } from '../../util/asset-layout'
import { t } from '../../util/i18n'
import AssetBrowser from '../asset-view/AssetBrowser.vue'

/** 组件属性。 */
defineProps<{
    /** 当前页签的素材列表。 */
    items: AssetSummary[]
    /** 是否还有下一页。 */
    hasMore: boolean
    /** 是否正在加载下一页。 */
    loadingMore: boolean
    /** 缩略图版本号。 */
    thumbRevision: number
    /** 相册 id，用于视口预热缩略图。 */
    albumId: string
    /** 当前过滤条件下的资产总数，用于虚拟滚动条。 */
    total?: number
    /** 受控选中集合（资产 ID），由宿主页面持有。 */
    selectedIds?: string[]
    /** 当前窗口在完整列表中的起始下标。 */
    startIndex?: number
}>()

/**
 * 当前页面（矩阵 / 瀑布流 / 列表）双向绑定。
 *
 * 面板只负责渲染，切换与滚动记忆由宿主页面持有。
 */
const layout = defineModel<AssetLayout>('layout', { required: true })

const emit = defineEmits<{
    /** 打开查看器。 */
    open: [index: number]
    /** 切换收藏。 */
    favorite: [asset: AssetSummary]
    /** 请求删除素材。 */
    remove: [asset: AssetSummary]
    /** 选择集变化，键为资产 ID。 */
    'selection-change': [ids: string[]]
    /** 请求素材右键菜单。 */
    'context-menu': [payload: { asset: AssetSummary; x: number; y: number }]
    /** 请求加载更多。 */
    'load-more': []
    /** 视口预热生成了新缩略图。 */
    'thumbs-warmed': []
    /** 请求直接跳到完整列表的某个下标。 */
    seek: [index: number]
}>()
</script>

<template>
    <AssetBrowser
        v-if="items.length > 0"
        :items="items"
        :layout="layout"
        :has-more="hasMore"
        :loading-more="loadingMore"
        :thumb-revision="thumbRevision"
        :album-id="albumId"
        :total="total"
        :selected-ids="selectedIds"
        :start-index="startIndex ?? 0"
        @open="emit('open', $event)"
        @favorite="emit('favorite', $event)"
        @remove="emit('remove', $event)"
        @selection-change="emit('selection-change', $event)"
        @context-menu="emit('context-menu', $event)"
        @load-more="emit('load-more')"
        @thumbs-warmed="emit('thumbs-warmed')"
        @seek="emit('seek', $event)"
    />
    <div v-else class="px-empty-fill">
        <PxEmpty :description="t('assets.empty')" />
    </div>
</template>
