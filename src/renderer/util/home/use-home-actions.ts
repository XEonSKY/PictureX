import { ref, type Ref } from 'vue'
import { clamp } from 'es-toolkit'
import type { AlbumSummary, AssetSummary } from '../../contracts'
import type { AlbumTab } from '../../components/home/types'
import { ensureGlobalTags, invalidateGlobalTags } from '../global-tags'
import { getSettings, removeAsset, restoreAsset, setAssetFavorite, tagAlbumAssets } from '../engine'
import { t } from '../i18n'

/** 创建首页资产动作组合式所需的外部状态。 */
export interface UseHomeAssetActionsOptions {
    /** 媒体页资产 */
    assets: Ref<AssetSummary[]>
    /** 收藏页资产 */
    favorites: Ref<AssetSummary[]>
    /** 当前标签页：决定查看器展示的是 assets 还是 favorites（UI-09） */
    tab: Ref<AlbumTab>
    /** 回收站资产 */
    trashAssets: Ref<AssetSummary[]>
    /** 首页相册列表 */
    albums: Ref<AlbumSummary[]>
    /** 当前打开的相册 */
    activeAlbum: Ref<AlbumSummary | null>
    /** 资产查看器下标 */
    viewerIndex: Ref<number | null>
    /** 回收站查看器下标 */
    trashViewerIndex: Ref<number | null>
    /** 网格选中的资产 ID */
    selectedIds: Ref<string[]>
    /** 网格选中的序号 */
    selectedSeqs: Ref<number[]>
    /** 回收站是否已加载 */
    trashLoaded: Ref<boolean>
    /** 删除前是否二次确认 */
    confirmBeforeDelete: Ref<boolean>
    /** 重新加载首页相册列表 */
    loadAlbums: (quiet?: boolean) => Promise<void>
    /** 加载媒体页资产 */
    loadAssets: (album: AlbumSummary, append?: boolean, quiet?: boolean) => Promise<void>
    /** 刷新当前相册资产 */
    refreshAssets: () => Promise<void>
    /** 显示动作级错误 */
    showActionError: (caught: unknown) => void
}

/** 首页资产动作组合式。 */
export interface UseHomeAssetActions {
    /** 待确认删除的资产 */
    deleteTarget: Ref<AssetSummary | null>
    /** 删除确认进行中 */
    deleting: Ref<boolean>
    /** 整册 AI 索引进行中 */
    tagging: Ref<boolean>
    /** AI 索引结果提示 */
    indexResult: Ref<string | null>
    /** 切换资产收藏 */
    toggleFavorite: (asset: AssetSummary) => Promise<void>
    /** 把资产移入回收站 */
    moveAssetToTrash: (asset: AssetSummary) => Promise<void>
    /** 按偏好询问是否删除 */
    requestDelete: (asset: AssetSummary) => void
    /** 确认删除待处理资产 */
    confirmDelete: () => Promise<void>
    /** 从回收站恢复资产 */
    restoreAssetFromTrash: (asset: AssetSummary) => Promise<void>
    /** 在回收站查看器里恢复当前资产 */
    restoreFromTrashViewer: (asset: AssetSummary) => Promise<void>
    /** 对当前相册执行整册 AI 索引 */
    runAiTagging: () => Promise<void>
    /** 清理结果提示的收尾定时器 */
    dispose: () => void
}

/**
 * 管理首页的资产动作：收藏、删除、恢复与 AI 索引。
 *
 * @param options 资产列表、查看器下标与刷新方法
 * @returns 动作状态与操作方法
 */
export function useHomeAssetActions(options: UseHomeAssetActionsOptions): UseHomeAssetActions {
    const {
        assets,
        favorites,
        tab,
        trashAssets,
        albums,
        activeAlbum,
        viewerIndex,
        trashViewerIndex,
        selectedIds,
        selectedSeqs,
        trashLoaded,
        confirmBeforeDelete,
        loadAlbums,
        loadAssets,
        refreshAssets,
        showActionError,
    } = options
    const deleteTarget = ref<AssetSummary | null>(null)
    const deleting = ref(false)
    /** 是否正在执行整册 AI 索引。 */
    const tagging = ref(false)
    /** 最近一次 AI 索引的结果提示。 */
    const indexResult = ref<string | null>(null)
    /** 结果提示的自动清除定时器。 */
    let indexResultTimer: number | undefined
    /** 正在切换收藏的资产 ID：避免连点造成的重复请求与状态回跳。 */
    const favoritePending = new Set<string>()

    /**
     * 切换资产收藏。
     *
     * @param asset 资产摘要
     * @returns 无
     */
    async function toggleFavorite(asset: AssetSummary): Promise<void> {
        if (favoritePending.has(asset.id)) {
            // 快速双击会发出两次「设为收藏」：第二次仍读到旧 prop，星标随后又翻回去。
            return
        }
        favoritePending.add(asset.id)
        try {
            const updated = await setAssetFavorite(asset.albumId, asset.seq, !asset.favorite)
            const index = assets.value.findIndex((item) => item.seq === updated.seq)
            if (index >= 0) {
                assets.value.splice(index, 1, updated)
            }
            if (updated.favorite) {
                if (!favorites.value.some((item) => item.seq === updated.seq)) {
                    favorites.value.unshift(updated)
                }
            } else {
                favorites.value = favorites.value.filter((item) => item.seq !== updated.seq)
            }
        } catch (caught) {
            showActionError(caught)
        } finally {
            favoritePending.delete(asset.id)
        }
    }

    /**
     * 把资产移入回收站，并在查看器里落到相邻项。
     *
     * @param asset 资产摘要
     * @returns 无
     */
    async function moveAssetToTrash(asset: AssetSummary): Promise<void> {
        try {
            // 查看器展示的是收藏页时以 favorites 为准，避免用 assets 的下标/长度判断（UI-09）。
            const viewerUsesFavorites = tab.value === 'favorites'
            const removedIndex = (viewerUsesFavorites ? favorites.value : assets.value).findIndex(
                (item) => item.seq === asset.seq,
            )
            await removeAsset(asset.albumId, asset.seq)
            trashLoaded.value = false
            // 本地直接移除该行，分页、筛选与滚动位置都保持不动。
            assets.value = assets.value.filter((item) => item.seq !== asset.seq)
            favorites.value = favorites.value.filter((item) => item.seq !== asset.seq)
            selectedSeqs.value = selectedSeqs.value.filter((seq) => seq !== asset.seq)
            selectedIds.value = selectedIds.value.filter((id) => id !== asset.id)
            if (viewerIndex.value !== null) {
                const remaining = viewerUsesFavorites ? favorites.value : assets.value
                // 删除后停留在下一张；已是最后一张则回退一张，列表为空才关闭查看器。
                viewerIndex.value =
                    remaining.length === 0
                        ? null
                        : clamp(removedIndex < 0 ? 0 : removedIndex, 0, remaining.length - 1)
            }
            await loadAlbums()
            const current = albums.value.find((item) => item.id === asset.albumId)
            if (current && activeAlbum.value?.id === current.id) {
                activeAlbum.value = current
            }
        } catch (caught) {
            showActionError(caught)
        }
    }

    /**
     * 按偏好询问是否把资产移入回收站。
     *
     * @param asset 目标资产
     * @returns 无
     */
    function requestDelete(asset: AssetSummary): void {
        if (!confirmBeforeDelete.value) {
            void moveAssetToTrash(asset)
            return
        }
        deleteTarget.value = asset
    }

    /**
     * 确认并把待处理资产移入回收站。
     *
     * @returns 无
     */
    async function confirmDelete(): Promise<void> {
        const target = deleteTarget.value
        if (!target || deleting.value) {
            return
        }
        deleting.value = true
        try {
            await moveAssetToTrash(target)
        } finally {
            deleting.value = false
            deleteTarget.value = null
        }
    }

    /**
     * 从回收站恢复资产并刷新当前列表。
     *
     * @param asset 资产摘要
     * @returns 无
     */
    async function restoreAssetFromTrash(asset: AssetSummary): Promise<void> {
        try {
            await restoreAsset(asset.albumId, asset.seq)
            trashAssets.value = trashAssets.value.filter((item) => item.seq !== asset.seq)
            await refreshAssets()
        } catch (caught) {
            showActionError(caught)
        }
    }

    /**
     * 在回收站查看器里恢复当前资产，并像删除那样把下标落到相邻项。
     *
     * @param asset 资产摘要
     * @returns 无
     */
    async function restoreFromTrashViewer(asset: AssetSummary): Promise<void> {
        const removed = trashAssets.value.findIndex((item) => item.seq === asset.seq)
        await restoreAssetFromTrash(asset)
        trashViewerIndex.value =
            trashAssets.value.length === 0 ? null : clamp(removed, 0, trashAssets.value.length - 1)
    }

    /**
     * 展示 AI 索引结果提示，并在数秒后自动收起。
     *
     * @param indexed 成功写入向量的资产数
     * @param tagged 新增标签的资产数
     * @returns 无
     */
    function showIndexResult(indexed: number, tagged: number): void {
        indexResult.value = t('ai.indexResult', { indexed, tagged })
        if (indexResultTimer !== undefined) {
            window.clearTimeout(indexResultTimer)
        }
        indexResultTimer = window.setTimeout(() => {
            indexResultTimer = undefined
            indexResult.value = null
        }, 6000)
    }

    /**
     * 对当前相册执行整册 AI 索引，同时写入标签与向量。
     *
     * @returns 无
     */
    async function runAiTagging(): Promise<void> {
        if (tagging.value || !activeAlbum.value) {
            return
        }
        tagging.value = true
        try {
            const settings = await getSettings()
            const result = await tagAlbumAssets(
                activeAlbum.value.id,
                undefined,
                200,
                settings.taggingMode,
            )
            invalidateGlobalTags()
            await ensureGlobalTags(true)
            showIndexResult(result.indexed, result.tagged)
            const affected = result.tagged + result.indexed
            if (affected > 0 && activeAlbum.value) {
                await loadAssets(activeAlbum.value)
            }
        } catch (caught) {
            // 整册打标失败要给出反馈，不能静默吞掉让用户以为成功（UI-17）。
            showActionError(caught)
        } finally {
            tagging.value = false
        }
    }

    /**
     * 清理结果提示的收尾定时器。
     *
     * @returns 无
     */
    function dispose(): void {
        if (indexResultTimer !== undefined) {
            window.clearTimeout(indexResultTimer)
            indexResultTimer = undefined
        }
    }

    return {
        deleteTarget,
        deleting,
        tagging,
        indexResult,
        toggleFavorite,
        moveAssetToTrash,
        requestDelete,
        confirmDelete,
        restoreAssetFromTrash,
        restoreFromTrashViewer,
        runAiTagging,
        dispose,
    }
}
