/**
 * 全局图库的资产级动作：收藏切换、移入回收站与右键菜单。
 *
 * 仅依赖当前列表、查看器下标与删除确认偏好，不持有取数逻辑。
 */
import { computed, ref, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { removeAsset, setAssetFavorite } from '../engine'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'
import { runGuardedAction } from '../guarded-action'

/** 资产动作依赖。 */
export interface LibraryAssetActionsOptions {
    /** 当前列表资产。 */
    readonly items: Ref<AssetSummary[]>
    /** 当前查看器下标。 */
    readonly viewerIndex: Ref<number | null>
    /** 是否删除前弹确认。 */
    readonly confirmBeforeDelete: Ref<boolean>
    /** 判断资产是否只从列表移除（全局相册散图不删除源文件）。 */
    readonly isListOnlyRemove?: (asset: AssetSummary) => boolean
    /** 打开指定下标的查看器。 */
    readonly openViewer: (index: number) => void
}

/** 资产动作状态与处理器。 */
export function useLibraryAssetActions(options: LibraryAssetActionsOptions) {
    const { items, viewerIndex, confirmBeforeDelete, isListOnlyRemove, openViewer } = options
    /** 资产级动作错误条。 */
    const actionError = ref<string | null>(null)
    /** 正在切换收藏的资产 ID：连点时只保留第一次请求。 */
    const favoritePending = new Set<string>()
    /** 资产右键菜单。 */
    const contextMenu = ref<{ asset: AssetSummary; x: number; y: number } | null>(null)
    /** 待确认删除的资产。 */
    const deleteTarget = ref<AssetSummary | null>(null)
    /** 删除提交中。 */
    const deleting = ref(false)

    /** 右键菜单项：图库没有相册级动作，只保留打开、收藏与删除。 */
    const menuItems = computed<{ key: string; label: string; danger?: boolean }[]>(() => {
        const menu = contextMenu.value
        if (!menu) {
            return []
        }
        const listOnly = isListOnlyRemove?.(menu.asset) === true
        return [
            { key: 'open', label: t('menu.open') },
            {
                key: 'favorite',
                label: menu.asset.favorite ? t('menu.unfavorite') : t('menu.favorite'),
            },
            listOnly
                ? { key: 'removeFromList', label: t('menu.removeFromList') }
                : { key: 'delete', label: t('menu.delete'), danger: true },
        ]
    })

    /** 打开资产右键菜单。 */
    function openAssetMenu(payload: { asset: AssetSummary; x: number; y: number }): void {
        contextMenu.value = payload
    }

    /** 切换资产收藏状态。 */
    async function toggleFavorite(asset: AssetSummary): Promise<void> {
        if (favoritePending.has(asset.id)) {
            return
        }
        favoritePending.add(asset.id)
        try {
            const updated = await setAssetFavorite(asset.albumId, asset.seq, !asset.favorite)
            const index = items.value.findIndex((item) => item.id === updated.id)
            if (index >= 0) {
                items.value.splice(index, 1, updated)
            }
        } catch (caught) {
            actionError.value = describeIpcError(caught, t('common.error'))
        } finally {
            favoritePending.delete(asset.id)
        }
    }

    /** 把资产移入回收站并从列表移除。 */
    async function removeItem(asset: AssetSummary): Promise<void> {
        try {
            await removeAsset(asset.albumId, asset.seq)
            items.value = items.value.filter((item) => item.id !== asset.id)
            if (viewerIndex.value !== null && viewerIndex.value >= items.value.length) {
                viewerIndex.value = items.value.length > 0 ? items.value.length - 1 : null
            }
        } catch (caught) {
            actionError.value = describeIpcError(caught, t('common.error'))
        }
    }

    /** 请求删除：未开确认时直接移入回收站，否则弹确认框。 */
    function requestDelete(asset: AssetSummary): void {
        if (!confirmBeforeDelete.value) {
            void removeItem(asset)
            return
        }
        deleteTarget.value = asset
    }

    /** 确认并把待删除资产移入回收站（带忙碌守卫）。 */
    function confirmDelete(): Promise<void> {
        return runGuardedAction({
            busy: deleting,
            target: deleteTarget.value,
            run: (target) => removeItem(target),
            reset: () => {
                deleteTarget.value = null
            },
        })
    }

    /** 处理右键菜单选择。 */
    function handleMenuSelect(key: string): void {
        const menu = contextMenu.value
        contextMenu.value = null
        if (!menu) {
            return
        }
        if (key === 'open') {
            const index = items.value.findIndex((asset) => asset.id === menu.asset.id)
            if (index >= 0) {
                openViewer(index)
            }
            return
        }
        if (key === 'favorite') {
            void toggleFavorite(menu.asset)
            return
        }
        if (key === 'delete' || key === 'removeFromList') {
            requestDelete(menu.asset)
        }
    }

    return {
        actionError,
        contextMenu,
        deleteTarget,
        deleting,
        menuItems,
        openAssetMenu,
        handleMenuSelect,
        toggleFavorite,
        removeItem,
        requestDelete,
        confirmDelete,
    }
}
