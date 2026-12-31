import { ref, type Ref } from 'vue'
import { clamp } from 'es-toolkit'
import type { AlbumSummary, AssetSummary } from '../../contracts'
import type { AlbumTab } from '../../components/home/types'
import { removeAsset, restoreAsset, setAssetFavorite } from '../engine'
import type { HomeFilters } from './use-home-assets'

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
    /** 刷新当前相册资产 */
    refreshAssets: () => Promise<void>
    /** 显示动作级错误 */
    showActionError: (caught: unknown) => void
    /** 当前筛选条件 */
    filters: Ref<HomeFilters>
    /** 刷新收藏列表（静默） */
    loadFavorites: (album: AlbumSummary, append?: boolean, quiet?: boolean) => Promise<void>
}

/** 首页资产动作组合式。 */
export interface UseHomeAssetActions {
    /** 待确认删除的资产 */
    deleteTarget: Ref<AssetSummary | null>
    /** 删除确认进行中 */
    deleting: Ref<boolean>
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
}

/**
 * 管理首页的资产动作：收藏、删除与恢复。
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
        refreshAssets,
        showActionError,
        filters,
        loadFavorites,
    } = options
    const deleteTarget = ref<AssetSummary | null>(null)
    const deleting = ref(false)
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
            const index = assets.value.findIndex((item) => item.id === updated.id)
            if (index >= 0) {
                const nextAssets = [...assets.value]
                nextAssets[index] = updated
                assets.value = nextAssets
            }
            if (updated.favorite) {
                if (tab.value === 'favorites') {
                    const filtered = filters.value.search !== '' || filters.value.tagIds.length > 0
                    if (filtered) {
                        // 收藏页处于筛选状态时不能盲目插到最前，按筛选条件静默重取。
                        const album = activeAlbum.value
                        if (album) {
                            void loadFavorites(album, false, true)
                        }
                    } else if (!favorites.value.some((item) => item.id === updated.id)) {
                        favorites.value = [updated, ...favorites.value]
                    }
                }
            } else {
                favorites.value = favorites.value.filter((item) => item.id !== updated.id)
                // 收藏页取消收藏后数组变短：查看器下标收敛到新的有效范围，空列表则关闭。
                if (tab.value === 'favorites' && viewerIndex.value !== null) {
                    viewerIndex.value =
                        favorites.value.length === 0
                            ? null
                            : clamp(viewerIndex.value, 0, favorites.value.length - 1)
                }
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
                (item) => item.id === asset.id,
            )
            await removeAsset(asset.albumId, asset.seq)
            trashLoaded.value = false
            // 本地直接移除该行，分页、筛选与滚动位置都保持不动。
            assets.value = assets.value.filter((item) => item.id !== asset.id)
            favorites.value = favorites.value.filter((item) => item.id !== asset.id)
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
            await loadAlbums(true)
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
            trashAssets.value = trashAssets.value.filter((item) => item.id !== asset.id)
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
        const removed = trashAssets.value.findIndex((item) => item.id === asset.id)
        await restoreAssetFromTrash(asset)
        trashViewerIndex.value =
            trashAssets.value.length === 0 ? null : clamp(removed, 0, trashAssets.value.length - 1)
    }

    return {
        deleteTarget,
        deleting,
        toggleFavorite,
        moveAssetToTrash,
        requestDelete,
        confirmDelete,
        restoreAssetFromTrash,
        restoreFromTrashViewer,
    }
}
