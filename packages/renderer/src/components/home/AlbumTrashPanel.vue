<script setup lang="ts">
import type { AssetSummary } from '@picturex/contracts'
import { PxEmpty } from '@picturex/ui'
import { t } from '../../lib/i18n'
import AssetBrowser from '../asset-view/AssetBrowser.vue'
import TrashToolbar from '../TrashToolbar.vue'

/** 组件属性。 */
defineProps<{
    /** 相册 id。 */
    albumId: string
    /** 回收站素材列表。 */
    items: AssetSummary[]
    /** 是否还有下一页。 */
    hasMore: boolean
    /** 是否正在加载下一页。 */
    loadingMore: boolean
    /** 缩略图版本号。 */
    thumbRevision: number
    /** 当前选中的素材序号。 */
    selectedSeqs: number[]
    /** 回收站中的资产总数，用于虚拟滚动条。 */
    total?: number
    /** 受控选中集合（资产 ID），由宿主页面持有。 */
    selectedIds?: string[]
}>()

/** 回收站固定使用详情列表：批量恢复与清理按行阅读，不参与页面切换。 */
const layout = 'list' as const

const emit = defineEmits<{
    /** 回收站已清空。 */
    purged: []
    /** 恢复素材。 */
    restore: [asset: AssetSummary]
    /** 打开查看器，参数为当前列表下标。 */
    open: [index: number]
    /** 选择集变化，键为资产 ID。 */
    'selection-change': [ids: string[]]
    /** 请求素材右键菜单。 */
    'context-menu': [payload: { asset: AssetSummary; x: number; y: number }]
    /** 请求加载更多。 */
    'load-more': []
    /** 视口预热生成了新缩略图。 */
    'thumbs-warmed': []
}>()
</script>

<template>
    <div class="panel-toolbar">
        <TrashToolbar :album-id="albumId" :selected-seqs="selectedSeqs" @purged="emit('purged')" />
    </div>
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
        trash
        @open="emit('open', $event)"
        @restore="emit('restore', $event)"
        @selection-change="emit('selection-change', $event)"
        @context-menu="emit('context-menu', $event)"
        @load-more="emit('load-more')"
        @thumbs-warmed="emit('thumbs-warmed')"
    />
    <div v-else class="px-empty-fill">
        <PxEmpty :description="t('trash.empty')" />
    </div>
</template>

<style scoped>
.panel-toolbar {
    display: flex;
    height: var(--px-control-h-sm);
    align-items: center;
    justify-content: flex-end;
    gap: var(--px-space-12);
    padding: var(--px-space-12) var(--px-page-gutter) 0;
}
</style>
