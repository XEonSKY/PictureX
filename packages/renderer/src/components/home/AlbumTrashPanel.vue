<script setup lang="ts">
import { ref } from 'vue'
import type { AssetSummary } from '@picturex/contracts'
import { PxDialog, PxEmpty } from '@xeonsky/app-ui'
import { purgeTrash } from '../../lib/engine'
import { t } from '../../lib/i18n'
import { describeIpcError } from '../../lib/ipc-error'
import AssetBrowser from '../asset-view/AssetBrowser.vue'
import TrashToolbar from '../TrashToolbar.vue'

/** 组件属性。 */
const props = defineProps<{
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

/** 待彻底删除的单条资产；为 null 时不显示确认框。 */
const pendingPurge = ref<AssetSummary | null>(null)
/** 是否正在提交清理。 */
const purging = ref(false)
/** 清理失败提示。 */
const purgeError = ref<string | null>(null)

/**
 * 请求彻底删除单条资产。
 *
 * @param asset 资产摘要
 * @returns 无
 */
function requestPurge(asset: AssetSummary): void {
    purgeError.value = null
    pendingPurge.value = asset
}

/**
 * 关闭彻底删除确认框。
 *
 * @returns 无
 */
function cancelPurge(): void {
    pendingPurge.value = null
    purgeError.value = null
}

/**
 * 彻底删除当前确认框中的资产。
 *
 * @returns 无
 */
async function confirmPurge(): Promise<void> {
    const asset = pendingPurge.value
    if (!asset || purging.value) {
        return
    }
    purging.value = true
    purgeError.value = null
    try {
        const result = await purgeTrash(props.albumId, [asset.seq])
        pendingPurge.value = null
        if (result.removed > 0) {
            emit('purged')
        }
    } catch (caught) {
        purgeError.value = describeIpcError(caught, t('common.error'))
    } finally {
        purging.value = false
    }
}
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
        @purge="requestPurge"
        @selection-change="emit('selection-change', $event)"
        @context-menu="emit('context-menu', $event)"
        @load-more="emit('load-more')"
        @thumbs-warmed="emit('thumbs-warmed')"
    />
    <div v-else class="px-empty-fill">
        <PxEmpty :description="t('trash.empty')" />
    </div>
    <PxDialog
        :open="pendingPurge !== null"
        :title="t('trash.purgeItem')"
        :ok-text="t('common.confirm')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="purging"
        @confirm="confirmPurge"
        @cancel="cancelPurge"
    >
        <p class="panel-hint">{{ t('trash.purgeItemConfirm') }}</p>
        <p v-if="purgeError" class="panel-hint panel-hint--danger" role="alert">{{ purgeError }}</p>
    </PxDialog>
</template>

<style scoped>
.panel-hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
}

.panel-hint--danger {
    color: var(--px-color-danger-fg);
}

.panel-toolbar {
    display: flex;
    height: var(--px-control-h-sm);
    align-items: center;
    justify-content: flex-end;
    gap: var(--px-space-12);
    padding: var(--px-space-12) var(--px-page-gutter) 0;
}
</style>
