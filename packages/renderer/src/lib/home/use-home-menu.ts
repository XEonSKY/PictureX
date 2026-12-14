import { computed, ref, type Ref } from 'vue'
import type { AlbumSummary, AssetSummary } from '@picturex/contracts'
import type { AlbumTab } from '../../components/home/types'
import { setAlbumCover } from '../engine'
import { t } from '../i18n'
import { pluginAssetMenuItems } from '../plugin-registry'

/** 首页右键菜单的当前目标。 */
export type HomeContextMenu =
    | { kind: 'asset'; x: number; y: number; asset: AssetSummary }
    | { kind: 'album'; x: number; y: number; album: AlbumSummary }

/** 右键菜单项。 */
interface HomeMenuItem {
    /** 菜单项标识 */
    key: string
    /** 显示文案 */
    label: string
    /** 是否使用危险色 */
    danger?: boolean
}

/** 创建首页右键菜单组合式所需的外部状态。 */
export interface UseHomeMenuOptions {
    /** 当前打开的相册 */
    activeAlbum: Ref<AlbumSummary | null>
    /** 当前相册页签 */
    tab: Ref<AlbumTab>
    /** 媒体页资产 */
    assets: Ref<AssetSummary[]>
    /** 收藏页资产 */
    favorites: Ref<AssetSummary[]>
    /** 打开相册 */
    openAlbum: (album: AlbumSummary) => void
    /** 打开重命名对话框 */
    openRenameAlbum: (album: AlbumSummary) => void
    /** 打开移除确认框 */
    openRemoveAlbum: (album: AlbumSummary) => void
    /** 打开资产查看器 */
    openViewer: (index: number) => void
    /** 打开标签编辑器 */
    openTagEditor: (seq: number) => void
    /** 切换资产收藏 */
    toggleFavorite: (asset: AssetSummary) => Promise<void>
    /** 从回收站恢复资产 */
    restoreAssetFromTrash: (asset: AssetSummary) => Promise<void>
    /** 请求删除资产 */
    requestDelete: (asset: AssetSummary) => void
    /** 相册更新完成 */
    onAlbumUpdated: (album: AlbumSummary) => Promise<void>
    /** 显示动作级错误 */
    showActionError: (caught: unknown) => void
}

/** 首页右键菜单组合式。 */
export interface UseHomeMenu {
    /** 当前右键菜单目标 */
    contextMenu: Ref<HomeContextMenu | null>
    /** 当前菜单项 */
    menuItems: Ref<HomeMenuItem[]>
    /** 打开资产右键菜单 */
    openAssetMenu: (payload: { asset: AssetSummary; x: number; y: number }) => void
    /** 打开相册右键菜单 */
    openAlbumMenu: (payload: { album: AlbumSummary; x: number; y: number }) => void
    /** 处理菜单选择 */
    handleMenuSelect: (key: string) => Promise<void>
}

/**
 * 管理首页的资产与相册右键菜单。
 *
 * @param options 菜单目标依赖的列表与动作回调
 * @returns 菜单状态与操作方法
 */
export function useHomeMenu(options: UseHomeMenuOptions): UseHomeMenu {
    const {
        activeAlbum,
        tab,
        assets,
        favorites,
        openAlbum,
        openRenameAlbum,
        openRemoveAlbum,
        openViewer,
        openTagEditor,
        toggleFavorite,
        restoreAssetFromTrash,
        requestDelete,
        onAlbumUpdated,
        showActionError,
    } = options
    const contextMenu = ref<HomeContextMenu | null>(null)

    /** 当前菜单项，按目标类型与页签生成。 */
    const menuItems = computed<HomeMenuItem[]>(() => {
        if (!contextMenu.value) {
            return []
        }
        if (contextMenu.value.kind === 'album') {
            return [
                { key: 'open', label: t('menu.open') },
                { key: 'rename', label: t('menu.rename') },
                { key: 'remove', label: t('menu.remove'), danger: true },
            ]
        }
        const asset = contextMenu.value.asset
        const pluginItems = pluginAssetMenuItems.value
            .filter((item) => item.when({ album: activeAlbum.value, asset }))
            .map((item) => ({ key: `plugin:${item.key}`, label: t(item.labelKey) }))
        return [
            { key: 'open', label: t('menu.open') },
            ...pluginItems,
            {
                key: 'favorite',
                label: asset.favorite ? t('menu.unfavorite') : t('menu.favorite'),
            },
            { key: 'tags', label: t('menu.tags') },
            ...(tab.value === 'trash'
                ? [{ key: 'restore', label: t('menu.restore') }]
                : [{ key: 'cover', label: t('menu.cover') }]),
            ...(tab.value === 'trash'
                ? []
                : [{ key: 'delete', label: t('menu.delete'), danger: true }]),
        ]
    })

    /**
     * 打开资产右键菜单。
     *
     * @param payload 菜单位置与资产
     * @returns 无
     */
    function openAssetMenu(payload: { asset: AssetSummary; x: number; y: number }): void {
        contextMenu.value = { kind: 'asset', ...payload }
    }

    /**
     * 打开相册右键菜单。
     *
     * @param payload 菜单位置与相册
     * @returns 无
     */
    function openAlbumMenu(payload: { album: AlbumSummary; x: number; y: number }): void {
        contextMenu.value = { kind: 'album', ...payload }
    }

    /**
     * 处理右键菜单选择。
     *
     * @param key 菜单项标识
     * @returns 无
     */
    async function handleMenuSelect(key: string): Promise<void> {
        const target = contextMenu.value
        contextMenu.value = null
        if (!target) {
            return
        }
        if (target.kind === 'album') {
            if (key === 'open') {
                openAlbum(target.album)
            } else if (key === 'rename') {
                openRenameAlbum(target.album)
            } else if (key === 'remove') {
                openRemoveAlbum(target.album)
            }
            return
        }
        const asset = target.asset
        if (key.startsWith('plugin:')) {
            const pluginKey = key.slice('plugin:'.length)
            const item = pluginAssetMenuItems.value.find((entry) => entry.key === pluginKey)
            if (item) {
                await item.run({ album: activeAlbum.value, asset })
            }
            return
        }
        if (key === 'open') {
            const list = tab.value === 'favorites' ? favorites.value : assets.value
            const index = list.findIndex((item) => item.seq === asset.seq)
            if (index >= 0) {
                openViewer(index)
            }
        } else if (key === 'favorite') {
            await toggleFavorite(asset)
        } else if (key === 'tags') {
            openTagEditor(asset.seq)
        } else if (key === 'restore') {
            await restoreAssetFromTrash(asset)
        } else if (key === 'delete') {
            requestDelete(asset)
        } else if (key === 'cover') {
            try {
                const updated = await setAlbumCover(asset.albumId, asset.seq)
                await onAlbumUpdated(updated)
            } catch (caught) {
                showActionError(caught)
            }
        }
    }

    return {
        contextMenu,
        menuItems,
        openAssetMenu,
        openAlbumMenu,
        handleMenuSelect,
    }
}
