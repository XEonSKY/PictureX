import { computed, ref, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { AlbumTab } from '../../components/home/types'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'

/** 创建首页选择集组合式所需的外部状态。 */
export interface UseHomeSelectionOptions {
    /** 当前相册页签 */
    tab: Ref<AlbumTab>
    /** 媒体页资产 */
    assets: Ref<AssetSummary[]>
    /** 收藏页资产 */
    favorites: Ref<AssetSummary[]>
    /** 回收站资产 */
    trashAssets: Ref<AssetSummary[]>
}

/** 首页网格选择集与批量操作弹窗组合式。 */
export interface UseHomeSelection {
    /** 网格选中的资产 ID */
    selectedIds: Ref<string[]>
    /** 网格选中资产在当前列表内的序号 */
    selectedSeqs: Ref<number[]>
    /** 批量重命名弹窗是否可见 */
    batchRenameOpen: Ref<boolean>
    /** 批量打标签弹窗是否可见 */
    batchTagOpen: Ref<boolean>
    /** 批量标签弹窗的写入方式 */
    batchTagMode: Ref<'add' | 'remove'>
    /** 动作级错误提示 */
    actionError: Ref<string | null>
    /** 显示一条动作级错误 */
    showActionError: (caught: unknown) => void
    /** 接收网格上报的选中资产 ID */
    onGridSelection: (ids: string[]) => void
    /** 同时清空受控选择集与序号列表 */
    clearSelection: () => void
    /** 打开批量重命名弹窗 */
    openBatchRename: () => void
    /** 打开批量打标签弹窗 */
    openBatchTag: (mode?: 'add' | 'remove') => void
    /** 收起批量操作弹窗 */
    closeBatchDialogs: () => void
    /** 清理动作级错误的收尾定时器 */
    dispose: () => void
}

/**
 * 管理首页的选择集、批量操作弹窗与动作级错误提示。
 *
 * @param options 当前页签与三份资产列表
 * @returns 选择集状态与操作方法
 */
export function useHomeSelection(options: UseHomeSelectionOptions): UseHomeSelection {
    const { tab, assets, favorites, trashAssets } = options
    const selectedIds = ref<string[]>([])
    const selectedSeqs = ref<number[]>([])
    /** 当前页签候选资产的 id→seq 映射，仅在列表或页签变化时重建。 */
    const candidateSeqMaps = computed(() => {
        const candidates =
            tab.value === 'trash'
                ? trashAssets.value
                : tab.value === 'favorites'
                  ? favorites.value
                  : assets.value
        return new Map(candidates.map((item) => [item.id, item.seq]))
    })
    /** 批量重命名弹窗是否可见。 */
    const batchRenameOpen = ref(false)
    /** 批量打标签弹窗是否可见。 */
    const batchTagOpen = ref(false)
    /** 批量标签弹窗的写入方式：打标签用 add，去标签用 remove。 */
    const batchTagMode = ref<'add' | 'remove'>('add')
    /** 动作级错误：收藏、删除、恢复等单次操作失败，只提示不替换列表。 */
    const actionError = ref<string | null>(null)
    /** 动作级错误提示的收尾定时器。 */
    let actionErrorTimer: number | undefined

    /**
     * 显示一条动作级错误。
     *
     * 列表级错误（加载失败）会替换内容区；单次操作失败不该让用户丢掉滚动位置与筛选条件，
     * 因此只在内联提示条里出现，5 秒后自动消失。
     *
     * @param caught 捕获到的异常
     * @returns 无
     */
    function showActionError(caught: unknown): void {
        actionError.value = describeIpcError(caught, t('common.error'))
        if (actionErrorTimer !== undefined) {
            window.clearTimeout(actionErrorTimer)
        }
        actionErrorTimer = window.setTimeout(() => {
            actionErrorTimer = undefined
            actionError.value = null
        }, 5000)
    }

    /**
     * 接收网格上报的选中资产 ID，换算成当前页签列表内的序号。
     *
     * 网格以资产 ID 作为选择键（图库里序号会跨相册重复），相册页只需要序号。
     * 换算源按当前页签取：收藏页的条目可能不在已加载的媒体页里，统一用 assets 会静默丢项。
     *
     * @param ids 选中的资产 ID
     * @returns 无
     */
    function onGridSelection(ids: string[]): void {
        selectedIds.value = ids
        const seqById = candidateSeqMaps.value
        selectedSeqs.value = ids
            .map((id) => seqById.get(id))
            .filter((seq): seq is number => seq !== undefined)
    }

    /**
     * 同时清空受控选择集与序号列表。
     *
     * @returns 无
     */
    function clearSelection(): void {
        selectedIds.value = []
        selectedSeqs.value = []
    }

    /**
     * 打开批量重命名弹窗。
     *
     * @returns 无
     */
    function openBatchRename(): void {
        batchRenameOpen.value = true
    }

    /**
     * 打开批量打标签弹窗。
     *
     * @param mode 写入方式，默认打标签
     * @returns 无
     */
    function openBatchTag(mode: 'add' | 'remove' = 'add'): void {
        batchTagMode.value = mode
        batchTagOpen.value = true
    }

    /**
     * 收起批量操作弹窗。
     *
     * @returns 无
     */
    function closeBatchDialogs(): void {
        batchRenameOpen.value = false
        batchTagOpen.value = false
    }

    /**
     * 清理动作级错误的收尾定时器。
     *
     * @returns 无
     */
    function dispose(): void {
        if (actionErrorTimer !== undefined) {
            window.clearTimeout(actionErrorTimer)
            actionErrorTimer = undefined
        }
    }

    return {
        selectedIds,
        selectedSeqs,
        batchRenameOpen,
        batchTagOpen,
        batchTagMode,
        actionError,
        showActionError,
        onGridSelection,
        clearSelection,
        openBatchRename,
        openBatchTag,
        closeBatchDialogs,
        dispose,
    }
}
