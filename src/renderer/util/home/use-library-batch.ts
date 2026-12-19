/**
 * 全局图库的批量选择与批量动作。
 *
 * 选择集由页面受控持有；选中项可能跨多个相册，而批量路由是相册级的，
 * 因此提交时按 albumId 分组逐组执行并累加影响数量。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { BatchActionKind } from '../asset-batch'
import {
    groupAssetsByAlbum,
    isCrossAlbum,
    resolveSelectedAssets,
    runAlbumBatchGroups,
} from '../asset-batch'
import { batchAssets } from '../engine'
import { t } from '../i18n'
import { notifySuccess } from '../notify'

/** 批量状态依赖。 */
export interface LibraryBatchOptions {
    /** 列表原始资产。 */
    readonly items: Ref<AssetSummary[]>
    /** 合并多页后的展示卡片。 */
    readonly mergedItems: ComputedRef<AssetSummary[]>
    /** 批量结束后重新加载列表。 */
    readonly reload: () => Promise<void>
}

/** 全局图库批量状态与动作。 */
export function useLibraryBatch(options: LibraryBatchOptions) {
    const { items, mergedItems, reload } = options
    /** 多选模式开关；关闭时批量条与选择集一并隐藏。 */
    const selectMode = ref(false)
    /** 网格上报的选中资产 ID；跨相册唯一，解析时按 id 还原资产。 */
    const selectedIds = ref<string[]>([])
    /** 批量提交中。 */
    const batchBusy = ref(false)
    /** 批量提交错误。 */
    const batchError = ref<string | null>(null)
    /** 批量重命名弹窗是否可见。 */
    const batchRenameOpen = ref(false)
    /** 批量打标签弹窗是否可见。 */
    const batchTagOpen = ref(false)
    /** 批量标签弹窗的写入方式：打标签用 add，去标签用 remove。 */
    const batchTagMode = ref<'add' | 'remove'>('add')

    /** 打开批量标签弹窗。 */
    function openBatchTag(mode: 'add' | 'remove'): void {
        batchTagMode.value = mode
        batchTagOpen.value = true
    }

    /** 选中资产：资产 ID 经列表还原，跨相册时可能来自多个相册。 */
    const selectedAssets = computed<AssetSummary[]>(() =>
        resolveSelectedAssets(items.value, selectedIds.value),
    )
    const selectedCount = computed<number>(() => selectedAssets.value.length)
    const crossAlbum = computed<boolean>(() => isCrossAlbum(selectedAssets.value))
    /** 单相册选择对应的相册 id；跨相册时为空，打标签与重命名不可用。 */
    const singleAlbumId = computed<string>(() =>
        crossAlbum.value ? '' : (selectedAssets.value[0]?.albumId ?? ''),
    )
    /** 单相册选择对应的序号，供相册级弹窗使用。 */
    const singleAlbumSeqs = computed<number[]>(() =>
        selectedAssets.value
            .filter((asset) => asset.albumId === singleAlbumId.value)
            .map((asset) => asset.seq),
    )

    /** 清空多选状态；受控选择集复位，不需要重建网格实例。 */
    function clearSelection(): void {
        selectedIds.value = []
        batchRenameOpen.value = false
        batchTagOpen.value = false
        batchError.value = null
    }

    /** 接收网格的选择集变化：勾选任意瓦片即自动进入多选模式。 */
    function onSelectionChange(ids: string[]): void {
        selectedIds.value = ids
        if (ids.length > 0) {
            selectMode.value = true
        }
    }

    /** 全选当前已加载的卡片；图库按合并后的代表资产计。 */
    function onSelectAll(): void {
        onSelectionChange(mergedItems.value.map((asset) => asset.id))
    }

    /** 批量操作收尾：清空选择、刷新列表并按影响数量提示。 */
    async function finishBatch(count: number, message: string): Promise<void> {
        clearSelection()
        await reload()
        if (count > 0) {
            notifySuccess(message)
        }
    }

    /** 提交批量动作。 */
    async function onBatchAction(action: BatchActionKind): Promise<void> {
        if (batchBusy.value || selectedAssets.value.length === 0) {
            return
        }
        batchBusy.value = true
        batchError.value = null
        try {
            const groups = groupAssetsByAlbum(selectedAssets.value)
            const affected = await runAlbumBatchGroups(groups, (albumId, seqs) =>
                batchAssets(albumId, seqs, action),
            )
            await finishBatch(affected, t('batch.done', { count: affected }))
        } catch (caught) {
            batchError.value =
                caught instanceof Error && caught.message ? caught.message : t('common.error')
            // 前面的相册可能已提交，刷新列表让界面与引擎保持一致；保留选择便于重试。
            await reload()
        } finally {
            batchBusy.value = false
        }
    }

    /** 批量打标签完成。 */
    async function onBatchTagged(count: number): Promise<void> {
        await finishBatch(
            count,
            t(batchTagMode.value === 'remove' ? 'batch.untagDone' : 'batch.tagDone', { count }),
        )
    }

    /** 批量重命名完成。 */
    async function onBatchRenamed(count: number): Promise<void> {
        await finishBatch(count, t('batch.done', { count }))
    }

    return {
        selectMode,
        selectedIds,
        batchBusy,
        batchError,
        batchRenameOpen,
        batchTagOpen,
        batchTagMode,
        selectedAssets,
        selectedCount,
        crossAlbum,
        singleAlbumId,
        singleAlbumSeqs,
        openBatchTag,
        clearSelection,
        onSelectionChange,
        onSelectAll,
        onBatchAction,
        onBatchTagged,
        onBatchRenamed,
    }
}
