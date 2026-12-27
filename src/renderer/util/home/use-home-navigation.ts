import { onActivated, onBeforeUnmount, onDeactivated, onMounted, watch, type Ref } from 'vue'
import type { AlbumSummary, AssetSummary, Settings } from '../../contracts'
import { APP_EVENTS } from '../app-events'
import { ensureGlobalTags } from '../global-tags'
import { matchesBinding, matchesGlobalShortcut } from '../keybindings'
import { registerKeymapScope } from '../keymap-scope'
import {
    consumePendingAlbum,
    consumePendingAssetAlbumId,
    consumePendingAssetSeq,
    OPEN_ALBUM_EVENT,
} from '../navigation'
import type { HomeContextMenu } from './use-home-menu'

/** 创建首页导航与生命周期组合式所需的外部状态。 */
export interface UseHomeNavigationOptions {
    /** 引擎是否就绪 */
    ready: () => boolean
    /** 当前打开的相册 */
    activeAlbum: Ref<AlbumSummary | null>
    /** 资产查看器下标 */
    viewerIndex: Ref<number | null>
    /** 回收站查看器下标 */
    trashViewerIndex: Ref<number | null>
    /** 标签编辑器序号 */
    tagEditorSeq: Ref<number | null>
    /** 当前右键菜单 */
    contextMenu: Ref<HomeContextMenu | null>
    /** 待确认删除的资产 */
    deleteTarget: Ref<AssetSummary | null>
    /** 相册对话框是否可见 */
    albumDialogOpen: Ref<boolean>
    /** 导出对话框是否可见 */
    exportOpen: Ref<boolean>
    /** 批量重命名对话框是否可见（失活时一并关闭，UI-08） */
    batchRenameOpen?: Ref<boolean>
    /** 批量打标签对话框是否可见（失活时一并关闭，UI-08） */
    batchTagOpen?: Ref<boolean>
    /** 相册是否已完成首批加载 */
    loaded: Ref<boolean>
    /** 列表级加载状态 */
    loading: Ref<boolean>
    /** 缩略图版本号 */
    thumbRevision: Ref<number>
    /** 相册封面版本号 */
    coverRevision: Ref<number>
    /** 键位绑定 */
    keybindings: Ref<Settings['keybindings']>
    /** 查看器双击标签的筛选回调 */
    onFilterTag: (event: Event) => void
    /** 聚焦页头相册搜索框；无法聚焦时返回 false */
    focusHeaderSearch: () => boolean
    /** 聚焦相册内的搜索框；无法聚焦时返回 false */
    focusAlbumSearch: () => boolean
    /** 返回相册列表 */
    goHome: () => void
    /** 打开相册 */
    openAlbum: (album: AlbumSummary) => void
    /** 按相册 ID 打开相册 */
    openAlbumById: (albumId: number) => Promise<AlbumSummary | null>
    /** 定位资产序号并打开查看器 */
    revealAsset: (seq: number) => Promise<void>
    /** 轻量窗口刷新：后台任务与图库事件不重放全部已加载页 */
    refreshAssetsWindow: () => Promise<void>
    /** 重新加载相册列表 */
    loadAlbums: (quiet?: boolean) => Promise<void>
    /** 清理页面内的收尾定时器 */
    dispose: () => void
}

/**
 * 管理首页的快捷键、跨视图事件、系统唤醒刷新与 KeepAlive 生命周期。
 *
 * 页面缓存后不会卸载，切走时必须解绑监听，否则隐藏页仍会响应快捷键与跨视图事件。
 *
 * @param options 页面状态、导航方法与清理回调
 * @returns 无
 */
export function useHomeNavigation(options: UseHomeNavigationOptions): void {
    const {
        ready,
        activeAlbum,
        viewerIndex,
        trashViewerIndex,
        tagEditorSeq,
        contextMenu,
        deleteTarget,
        albumDialogOpen,
        exportOpen,
        batchRenameOpen,
        batchTagOpen,
        loaded,
        loading,
        thumbRevision,
        coverRevision,
        keybindings,
        onFilterTag,
        focusHeaderSearch,
        focusAlbumSearch,
        goHome,
        openAlbum,
        openAlbumById,
        revealAsset,
        refreshAssetsWindow,
        loadAlbums,
        dispose,
    } = options
    /** 引擎任务事件的取消订阅句柄。 */
    let unsubscribeTasks: (() => void) | null = null
    /** 任务完成后的刷新防抖定时器。 */
    let refreshTimer: number | undefined
    /** 键位作用域的释放函数；页面失活时解绑。 */
    let unregisterKeymap: (() => void) | null = null

    /**
     * 处理相册页的全局快捷键。
     *
     * @param event 键盘事件
     * @returns 是否消费了本次按键
     */
    function onKeydown(event: KeyboardEvent): boolean {
        if (event.defaultPrevented) {
            return false
        }
        if (matchesGlobalShortcut(event, 'global.focusSearch', keybindings.value.overrides)) {
            // 相册列表页聚焦页头的相册搜索框，相册内聚焦当前页签的搜索框。
            const focused = activeAlbum.value ? focusAlbumSearch() : focusHeaderSearch()
            if (!focused) {
                return false
            }
            event.preventDefault()
            return true
        }
        if (
            !matchesBinding(event, 'global.back', keybindings.value.overrides) ||
            !activeAlbum.value
        ) {
            return false
        }
        if (
            viewerIndex.value !== null ||
            tagEditorSeq.value !== null ||
            contextMenu.value !== null ||
            deleteTarget.value !== null ||
            albumDialogOpen.value ||
            exportOpen.value
        ) {
            return false
        }
        goHome()
        return true
    }

    /**
     * 系统唤醒后刷新数据，保留当前视图状态。
     *
     * @returns 无
     */
    function onResume(): void {
        thumbRevision.value += 1
        coverRevision.value += 1
        if (activeAlbum.value) {
            void refreshAssetsWindow()
        } else {
            void loadAlbums()
        }
    }

    /**
     * 打开从其它视图请求的相册。
     *
     * @param event 携带相册摘要的自定义事件
     * @returns 无
     */
    function onOpenAlbum(event: Event): void {
        const detail = (event as CustomEvent<AlbumSummary | undefined>).detail
        if (!detail || typeof detail.id !== 'number') {
            // 按相册 ID 请求时没有摘要随行，事件路径也要能接住。
            const albumId = consumePendingAssetAlbumId()
            const seq = consumePendingAssetSeq()
            if (albumId) {
                void openAlbumById(albumId).then((album) => {
                    if (album && seq !== null) {
                        void revealAsset(seq)
                    }
                })
            }
            return
        }
        openAlbum(detail)
        // 请求打开相册并定位资产时，序号与相册一起消费，避免只切相册不开查看器。
        const seq = consumePendingAssetSeq()
        if (seq !== null) {
            void revealAsset(seq)
        }
    }

    /**
     * 绑定页面级全局监听。
     *
     * @returns 无
     */
    function bindWindowListeners(): void {
        // KeepAlive 首次挂载与再次激活都会走这里：先释放旧作用域，避免重复入栈。
        unregisterKeymap?.()
        unregisterKeymap = registerKeymapScope(onKeydown)
        window.addEventListener(APP_EVENTS.resume, onResume)
        window.addEventListener(APP_EVENTS.filterTag, onFilterTag)
        window.addEventListener(OPEN_ALBUM_EVENT, onOpenAlbum)
    }

    /**
     * 解绑页面级全局监听。
     *
     * @returns 无
     */
    function unbindWindowListeners(): void {
        unregisterKeymap?.()
        unregisterKeymap = null
        window.removeEventListener(APP_EVENTS.resume, onResume)
        window.removeEventListener(APP_EVENTS.filterTag, onFilterTag)
        window.removeEventListener(OPEN_ALBUM_EVENT, onOpenAlbum)
    }

    /**
     * 消费其它视图留下的落位请求：打开相册或定位到指定资产。
     *
     * 请求在页面尚未激活时发出，因此首次挂载与重新激活都要尝试一次；
     * 取走后即清空，重复调用无副作用。
     *
     * @returns 无
     */
    function consumePendingNavigation(): void {
        const pending = consumePendingAlbum()
        if (pending) {
            openAlbum(pending)
            const seq = consumePendingAssetSeq()
            if (seq !== null) {
                void revealAsset(seq)
            }
            return
        }
        // 按相册 ID 请求（例如 Pixiv 页点作品）：相册摘要没有随行，这里先解析出来再定位资产。
        const albumId = consumePendingAssetAlbumId()
        if (!albumId) {
            return
        }
        const seq = consumePendingAssetSeq()
        void openAlbumById(albumId).then((album) => {
            if (album && seq !== null) {
                void revealAsset(seq)
            }
        })
    }

    watch(
        ready,
        (value) => {
            if (value && !loaded.value && !loading.value) {
                void loadAlbums()
            }
        },
        { immediate: true },
    )

    const subscribeTaskEvents = (): void => {
        if (unsubscribeTasks) {
            return
        }
        unsubscribeTasks = window.picturex.engine.onEvent((event) => {
            if (event.type !== 'task.status' || event.status !== 'completed') {
                return
            }
            // 导入、分析、索引与 Pixiv 同步都会改变相册内容，统一走一次内容刷新。
            if (refreshTimer !== undefined) {
                window.clearTimeout(refreshTimer)
            }
            refreshTimer = window.setTimeout(() => {
                refreshTimer = undefined
                if (activeAlbum.value) {
                    void refreshAssetsWindow()
                } else {
                    void loadAlbums()
                }
                void ensureGlobalTags(true)
            }, 600)
        })
    }

    const unsubscribeTaskEvents = (): void => {
        unsubscribeTasks?.()
        unsubscribeTasks = null
        if (refreshTimer !== undefined) {
            window.clearTimeout(refreshTimer)
            refreshTimer = undefined
        }
    }

    onMounted(() => {
        bindWindowListeners()
        consumePendingNavigation()
        subscribeTaskEvents()
    })

    onActivated(() => {
        // 从别的视图回来：恢复监听，并补做离开期间到达的落位请求。
        bindWindowListeners()
        consumePendingNavigation()
        subscribeTaskEvents()
    })

    onDeactivated(() => {
        unbindWindowListeners()
        // 隐藏页不应继续响应任务事件刷新大列表（UI-06/07）。
        unsubscribeTaskEvents()
        // 缓存页不应保留任何浮层：查看器与弹窗都挂在 body 上，留着会盖住下一个页面（UI-08）。
        contextMenu.value = null
        viewerIndex.value = null
        trashViewerIndex.value = null
        deleteTarget.value = null
        tagEditorSeq.value = null
        albumDialogOpen.value = false
        exportOpen.value = false
        if (batchRenameOpen) {
            batchRenameOpen.value = false
        }
        if (batchTagOpen) {
            batchTagOpen.value = false
        }
    })

    onBeforeUnmount(() => {
        unbindWindowListeners()
        unsubscribeTaskEvents()
        dispose()
    })
}
