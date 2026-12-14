<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { looseAlbumRootPath, type AlbumSummary } from '@picturex/contracts'
import { PxButton, PxEmpty, PxSegmented, PxStatePanel, PxTag } from '@xeonsky/app-ui'
import type { PxSegmentedItem } from '@xeonsky/app-ui'
import AlbumGrid from '@picturex/renderer/components/AlbumGrid.vue'
import AssetTagEditor from '@picturex/renderer/components/AssetTagEditor.vue'
import AssetToolbar from '@picturex/renderer/components/AssetToolbar.vue'
import BatchActionBar from '@picturex/renderer/components/BatchActionBar.vue'
import BatchRenameDialog from '@picturex/renderer/components/BatchRenameDialog.vue'
import BatchTagDialog from '@picturex/renderer/components/BatchTagDialog.vue'
import GroupBoard from '@picturex/renderer/components/GroupBoard.vue'
import ExportDialog from '@picturex/renderer/components/ExportDialog.vue'
import PxContextMenu from '@picturex/renderer/components/PxContextMenu.vue'
import AlbumAssetPanel from '@picturex/renderer/components/home/AlbumAssetPanel.vue'
import AlbumSearchPanel from '@picturex/renderer/components/home/AlbumSearchPanel.vue'
import AlbumSettingsStack from '@picturex/renderer/components/home/AlbumSettingsStack.vue'
import AlbumTabNav from '@picturex/renderer/components/home/AlbumTabNav.vue'
import AlbumTagsPanel from '@picturex/renderer/components/home/AlbumTagsPanel.vue'
import GlobalAlbumPanel from '@picturex/renderer/components/home/GlobalAlbumPanel.vue'
import AlbumTrashPanel from '@picturex/renderer/components/home/AlbumTrashPanel.vue'
import AssetDeleteDialog from '@picturex/renderer/components/home/AssetDeleteDialog.vue'
import HomeAlbumDialogs from '@picturex/renderer/components/home/HomeAlbumDialogs.vue'
import HomeDiscover from '@picturex/renderer/components/home/HomeDiscover.vue'
import HomeHeader from '@picturex/renderer/components/home/HomeHeader.vue'
import type { AlbumTab } from '@picturex/renderer/components/home/types'
import ViewerOverlay from '@picturex/renderer/components/viewer/ViewerOverlay.vue'
import { useAssetPages, type AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { useAssetSort } from '@picturex/renderer/lib/asset-sort'
import { APP_EVENTS, appEventDetail, dispatchAppEvent } from '@picturex/renderer/lib/app-events'
import { importableMediaExtensions } from '@picturex/contracts'
import { startImport, verifyLinkedAlbum } from '@picturex/renderer/lib/engine'
import { ensureGlobalTags, invalidateGlobalTags } from '@picturex/renderer/lib/global-tags'
import { useAssetDrop } from '@picturex/renderer/lib/home/use-asset-drop'
import { isWebImportUnavailable } from '@picturex/renderer/lib/import-source'
import { registerHistoryInterceptor } from '@picturex/renderer/lib/history'
import { useHomeAssetActions } from '@picturex/renderer/lib/home/use-home-actions'
import { useHomeAlbums } from '@picturex/renderer/lib/home/use-home-albums'
import { useHomeAssets, type HomeFilters } from '@picturex/renderer/lib/home/use-home-assets'
import { useHomeDrop } from '@picturex/renderer/lib/home/use-home-drop'
import { useHomeMenu } from '@picturex/renderer/lib/home/use-home-menu'
import { useHomeNavigation } from '@picturex/renderer/lib/home/use-home-navigation'
import { useHomeSelection } from '@picturex/renderer/lib/home/use-home-selection'
import { useHomeTags } from '@picturex/renderer/lib/home/use-home-tags'
import { useHomeTrash } from '@picturex/renderer/lib/home/use-home-trash'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { notifyError, notifySuccess } from '@picturex/renderer/lib/notify'
import { usePreferences } from '@picturex/renderer/lib/preferences'
import { resetScrollTop, useNavHome } from '@picturex/renderer/lib/use-nav-home'

/** 相册内容页签，按固定顺序展示。 */
const albumTabs: readonly AlbumTab[] = [
    'assets',
    'search',
    'favorites',
    'groups',
    'tags',
    'trash',
    'settings',
]

/** 组件属性。 */
const props = defineProps<{
    /** 引擎是否就绪 */
    ready: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    'import-started': []
}>()

/** 列表级加载状态，相册与资产列表共用。 */
const loading = ref(false)
/** 列表级错误文案，相册与资产列表共用。 */
const error = ref<string | null>(null)
/** 检索请求进行中，不遮挡列表避免搜索框失焦。 */
const searching = ref(false)
/** 资产或回收站列表正在加载下一页。 */
const loadingMore = ref(false)
/** 当前打开的相册；为空表示在相册列表页。 */
const activeAlbum = ref<AlbumSummary | null>(null)
/** 相册详情打开时通知外壳隐藏移动端底栏，把内容区完整让出来。 */
watch(activeAlbum, (album) => {
    dispatchAppEvent(APP_EVENTS.albumOpen, album !== null)
})

/**
 * 图库在别处发生变化时静默刷新当前视图。
 *
 * 只处理与当前相册相关的事件；跨相册写操作只刷新相册列表的计数与封面。
 *
 * @param event 图库变更事件
 * @returns 无
 */
function onLibraryChanged(event: Event): void {
    const detail = appEventDetail<'px:library-changed'>(event)
    if (!detail) {
        return
    }
    void loadAlbums(true)
    const album = activeAlbum.value
    if (!album) {
        return
    }
    if (detail.albumId !== album.id) {
        return
    }
    if (detail.kind === 'album.deleted') {
        goHome()
        return
    }
    if (tab.value === 'favorites') {
        favoritesLoaded.value = false
        void loadFavorites(album, false, true)
        return
    }
    if (tab.value === 'trash') {
        trashLoaded.value = false
        void loadTrash(album)
        return
    }
    void loadAssets(album, false, true)
}

onMounted(() => {
    window.addEventListener(APP_EVENTS.libraryChanged, onLibraryChanged)
})

onBeforeUnmount(() => {
    window.removeEventListener(APP_EVENTS.libraryChanged, onLibraryChanged)
    dispatchAppEvent(APP_EVENTS.albumOpen, false)
})

/** 当前打开的是全局相册：内容为全库媒体与全局标签，不再走相册资产流水线。 */
const isGlobalAlbum = computed<boolean>(() => {
    const album = activeAlbum.value
    return album !== null && album.kind === 'linked' && album.rootPath === looseAlbumRootPath
})
/** 相册列表滚动容器：侧栏回到相册首页时复位到顶部。 */
const albumListRef = ref<HTMLElement | null>(null)
/** 当前相册页签。 */
const tab = ref<AlbumTab>('assets')
/** 重复与相似页的二级模式；切换器在页头「更多」左侧。 */
const groupMode = ref<'duplicates' | 'similar'>('duplicates')
/** 资产查看器下标；null 表示关闭。 */
const viewerIndex = ref<number | null>(null)
/** 回收站查看器的下标：与普通查看器分开，列表来源不同。 */
const trashViewerIndex = ref<number | null>(null)
/** 当前打开标签编辑器的资产序号；null 表示关闭。 */
const tagEditorSeq = ref<number | null>(null)
/** 缩略图版本号，系统唤醒后递增以触发重取。 */
const thumbRevision = ref(0)
/** 默认排序偏好。 */
const { field: defaultSortField, direction: defaultSortDirection } = useAssetSort()
/** 删除确认与键位偏好。 */
const { confirmBeforeDelete, keybindings } = usePreferences()
/** 资产筛选条件。 */
const filters = ref<HomeFilters>({
    search: '',
    tagIds: [],
    favorite: false,
    sort: defaultSortField.value,
    direction: defaultSortDirection.value,
    semantic: false,
})
/** 选择集清空代理：资产组合式先于选择集创建，调用时机在初始化之后。 */
let clearSelectionProxy = (): void => {}

/** 相册列表组合式。 */
const {
    albums,
    albumCursor,
    albumsLoadingMore,
    albumQuery,
    loaded,
    coverRevision,
    albumDialogOpen,
    albumDialogMode,
    createMode,
    albumDialogAlbum,
    loadAlbums,
    loadMoreAlbums,
    onAlbumSearch,
    onAlbumSortChange,
    openCreateAlbum,
    openRenameAlbum,
    openRemoveAlbum,
} = useHomeAlbums({ loading, error })

/** 资产与收藏列表组合式。 */
const {
    assets,
    favorites,
    assetCursor,
    favoritesCursor,
    assetStart,
    favoriteStart,
    seekAssets,
    seekFavorites,
    assetTotal,
    favoriteTotal,
    currentAssets,
    favoritesLoaded,
    mergedAssets,
    tagFilterNamesText,
    openMergedViewer,
    loadAssets,
    loadFavorites,
    startAssetLoad,
    loadMoreAssets,
    loadMoreFavorites,
    refreshAssets,
    applyFilters,
    onSearchQuery,
    filterByTag,
    clearTagFilter,
    clearTagFilterNames,
    removeTagFilter,
    onFilterTag,
    revealAsset,
    resetForAlbum,
    clearForHome,
    cancelReveal,
} = useHomeAssets({
    activeAlbum,
    tab,
    filters,
    loading,
    error,
    searching,
    loadingMore,
    albums,
    loadAlbums,
    openViewer: (index) => {
        viewerIndex.value = index
    },
    closeViewer: () => {
        viewerIndex.value = null
    },
    clearSelection: () => clearSelectionProxy(),
})

/**
 * 分组卡片与原始资产的比例。
 *
 * 插件可能把同一作品的多个分P 合成一张卡片；窗口下标与画布高度都在卡片空间里计算，
 * 而引擎分页按原始资产计数，因此两处需要按比例换算。
 */
const mergedScale = computed<number>(() =>
    currentAssets.value.length > 0 ? mergedAssets.value.length / currentAssets.value.length : 1,
)

/** 卡片空间里的窗口起点。 */
const displayAssetStart = computed<number>(() =>
    Math.round(
        (tab.value === 'favorites' ? favoriteStart.value : assetStart.value) * mergedScale.value,
    ),
)

/** 卡片空间里的资产总数。 */
const displayAssetTotal = computed<number | undefined>(() => {
    const total = tab.value === 'favorites' ? favoriteTotal.value : assetTotal.value
    return total === null ? undefined : Math.round(total * mergedScale.value)
})

/**
 * 把视图的卡片下标换算回原始资产下标，再直接取目标区域。
 *
 * @param index 卡片空间里的目标下标
 * @returns 无
 */
function onGridSeek(index: number): void {
    const raw = Math.max(0, Math.round(index / mergedScale.value))
    if (tab.value === 'favorites') {
        seekFavorites(raw)
    } else {
        seekAssets(raw)
    }
}

/** 回收站列表组合式。 */
const {
    trashAssets,
    trashCursor,
    trashTotal,
    trashLoaded,
    loadTrash,
    loadMoreTrash,
    resetForAlbum: resetTrashForAlbum,
    clearForHome: clearTrashForHome,
} = useHomeTrash({ activeAlbum, loading, error, loadingMore })

/** 标签页组合式。 */
const { albumTags, albumTagsLoading, loadAlbumTags } = useHomeTags()

/**
 * 相册内标签被重命名或移除：刷新标签缓存，并清掉已经失效的筛选条件。
 *
 * @param tagId 被修改的原标签 ID
 * @returns 无
 */
function onAlbumTagsChanged(tagId: string): void {
    const album = activeAlbum.value
    if (!album) {
        return
    }
    invalidateGlobalTags()
    if (filters.value.tagIds.includes(tagId)) {
        filters.value.tagIds = filters.value.tagIds.filter((id) => id !== tagId)
        clearTagFilterNames()
        applyFilters({
            tagIds: filters.value.tagIds,
            favorite: filters.value.favorite,
            sort: filters.value.sort,
            direction: filters.value.direction,
        })
    }
    void loadAlbumTags(album.id)
}

/** 选择集与批量弹窗组合式。 */
const {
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
    dispose: disposeSelection,
} = useHomeSelection({ tab, assets, favorites, trashAssets })
clearSelectionProxy = clearSelection

/** 资产动作组合式。 */
const {
    deleteTarget,
    deleting,
    tagging,
    indexResult,
    toggleFavorite,
    requestDelete,
    confirmDelete,
    restoreAssetFromTrash,
    restoreFromTrashViewer,
    runAiTagging,
    dispose: disposeActions,
} = useHomeAssetActions({
    assets,
    favorites,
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
})

/** 右键菜单组合式。 */
const { contextMenu, menuItems, openAssetMenu, openAlbumMenu, handleMenuSelect } = useHomeMenu({
    activeAlbum,
    tab,
    assets,
    favorites,
    openAlbum: (album) => {
        openAlbum(album)
    },
    openRenameAlbum,
    openRemoveAlbum,
    openViewer: (index) => {
        viewerIndex.value = index
    },
    openTagEditor,
    toggleFavorite,
    restoreAssetFromTrash,
    requestDelete,
    onAlbumUpdated,
    showActionError,
})

/** 导入、导出与拖放导入组合式。 */
const { exportOpen, onImportStarted, onAlbumDropImported } = useHomeDrop({
    loadAlbums,
    onImportStarted: () => {
        emit('import-started')
    },
})

/**
 * 直连导入：直接弹出系统选择器，不再经过导入向导。
 *
 * 先尝试多选文件（按可导入扩展名过滤）；用户清空选择时再弹一次目录选择，
 * 这样「选文件」与「选文件夹」都不需要额外步骤。选到的多个路径合成一个导入任务，
 * 重复策略取默认的「自动」，与拖拽导入保持一致。
 *
 * @returns 无
 */
async function importDirect(mode: 'files' | 'folder'): Promise<void> {
    const album = activeAlbum.value
    if (!album) {
        return
    }
    if (isWebImportUnavailable()) {
        notifyError(t('assets.dropUnsupported'))
        return
    }
    try {
        let sources: string[] = []
        if (mode === 'folder') {
            const directory = await window.picturex.app.pickDirectory()
            sources = directory ? [directory] : []
        } else {
            sources = await window.picturex.app.pickFiles({
                extensions: [...importableMediaExtensions],
            })
        }
        if (sources.length === 0) {
            return
        }
        const [primary, ...rest] = sources
        if (!primary) {
            return
        }
        await startImport(album.id, primary, rest, { onDuplicate: 'auto' })
        onImportStarted()
    } catch (caught) {
        notifyError(describeIpcError(caught, t('common.error')))
    }
}

/** 只有自有相册的媒体页接受拖放导入：关联相册与全局相册的源目录不可写。 */
const assetDropEnabled = computed<boolean>(() => {
    const album = activeAlbum.value
    return album !== null && tab.value === 'assets' && album.kind !== 'linked'
})

/** 投放高亮文案；Web 模式直接说明不支持本地导入。 */
const assetDropText = computed<string>(() =>
    t(isWebImportUnavailable() ? 'assets.dropUnsupported' : 'assets.dropRelease'),
)

/** 媒体页拖放导入。 */
const {
    dragging: assetDropActive,
    onDragEnter: onAssetDragEnter,
    onDragOver: onAssetDragOver,
    onDragLeave: onAssetDragLeave,
    onDrop: onAssetDrop,
} = useAssetDrop({
    album: activeAlbum,
    enabled: assetDropEnabled,
    onError: showActionError,
    onQueued: (count) => {
        notifySuccess(t('album.dropQueued', { count }))
    },
    onImported: async () => {
        await refreshAssets()
    },
})

/** 分组模式的分段控件选项。 */
const groupModeItems = computed<PxSegmentedItem[]>(() => [
    { value: 'duplicates', label: t('groups.mode.duplicates') },
    { value: 'similar', label: t('groups.mode.similar') },
])

/** 分段控件的字符串值 ↔ 分组模式。 */
const groupModeValue = computed<string>({
    get: () => groupMode.value,
    set: (value) => {
        groupMode.value = value === 'similar' ? 'similar' : 'duplicates'
    },
})

/** 页头实例，供快捷键聚焦相册搜索框。 */
const homeHeaderRef = ref<InstanceType<typeof HomeHeader> | null>(null)
/** 首页内容分区实例，导入完成后主动刷新最近照片。 */
const discoverRef = ref<InstanceType<typeof HomeDiscover> | null>(null)
/** 搜索标签页面板实例，用于聚焦搜索框。 */
const searchPanelRef = ref<InstanceType<typeof AlbumSearchPanel> | null>(null)
/** 工具栏实例，用于聚焦工具栏搜索框。 */
const toolbarRef = ref<InstanceType<typeof AssetToolbar> | null>(null)
/** 资产页面容器：包住矩阵 / 瀑布流 / 列表三个页面，切换时用来查滚动容器。 */
const assetAreaRef = ref<HTMLElement | null>(null)
/** 当前页面与三个页面各自的滚动记忆。 */
const {
    layout: assetLayout,
    entering: pageEntering,
    switchPage,
    reset: resetAssetPages,
} = useAssetPages(() => assetAreaRef.value)

/**
 * 切换资产页面。
 *
 * 先记录当前页面的滚动位置，切过去后按目标页面的记录恢复，并播放内容区入场动画。
 *
 * @param next 目标页面
 * @returns 无
 */
function onPageChange(next: AssetLayout): void {
    void switchPage(next)
}

/**
 * 按相册 ID 打开相册。
 *
 * 跨视图跳转只带相册 ID，先把相册清单取到再交给 openAlbum。
 *
 * @param albumId 相册 ID
 * @returns 打开的相册；清单里没有该相册时为 null
 */
async function openAlbumById(albumId: string): Promise<AlbumSummary | null> {
    let album = albums.value.find((item) => item.id === albumId) ?? null
    if (!album) {
        await loadAlbums(true)
        album = albums.value.find((item) => item.id === albumId) ?? null
    }
    if (!album) {
        return null
    }
    openAlbum(album)
    return album
}

/**
 * 打开最近照片所属的相册并定位到该照片。
 *
 * @param payload 相册 ID 与资产序号
 * @returns 无
 */
async function openRecentAsset(payload: { albumId: string; seq: number }): Promise<void> {
    const album = await openAlbumById(payload.albumId)
    if (album) {
        await revealAsset(payload.seq)
    }
}

/**
 * 打开「全部媒体」：找到全局相册后进入其详情。
 *
 * @returns 无
 */
async function openLibrary(): Promise<void> {
    let album =
        albums.value.find(
            (item) => item.kind === 'linked' && item.rootPath === looseAlbumRootPath,
        ) ?? null
    if (!album) {
        await loadAlbums(true)
        album =
            albums.value.find(
                (item) => item.kind === 'linked' && item.rootPath === looseAlbumRootPath,
            ) ?? null
    }
    if (album) {
        openAlbum(album)
    }
}

/**
 * 拖拽导入提交后刷新内容分区。
 *
 * @param payload 目标相册与提交数量
 * @returns 无
 */
function onAlbumImported(payload: { album: AlbumSummary; count: number }): void {
    onAlbumDropImported(payload)
    discoverRef.value?.refresh()
}

/**
 * 打开相册：重置页签、筛选、选择集与三份列表游标，并加载首批资产。
 *
 * @param album 相册摘要
 * @returns 无
 */
function openAlbum(album: AlbumSummary): void {
    activeAlbum.value = album
    // 上一册的错误不能带到新相册；全局相册由面板自己报错。
    error.value = null
    // 换相册后旧相册的滚动位置不再成立，三个页面都从顶部重新开始。
    resetAssetPages()
    tab.value = 'assets'
    filters.value.search = ''
    filters.value.semantic = false
    // 标签是相册内 scoped 的，换相册后沿用旧标签只会得到空列表，这里一并清空。
    filters.value.tagIds = []
    clearTagFilterNames()
    clearSelection()
    resetTrashForAlbum()
    resetForAlbum()
    // 全局相册由 GlobalAlbumPanel 自己取全库列表，不需要按册加载资产。
    if (isGlobalAlbum.value) {
        return
    }
    // 关联相册在打开时校验一次：源目录里被移走或删掉的文件自动解除关联。
    if (album.kind === 'linked') {
        void verifyLinkedAlbum(album.id)
            .then((result) => {
                if (result.removed > 0) {
                    void loadAssets(album)
                }
            })
            .catch(() => undefined)
    }
    // 记录首批请求：跨视图落位需要等它完成后再定位资产序号。
    void startAssetLoad(album)
}

/**
 * 选择相册页签并按需加载对应列表。
 *
 * @param next 目标页签
 * @returns 无
 */
function selectTab(next: AlbumTab): void {
    tab.value = next
    clearSelection()
    // 换页签时回收站查看器一定失效：它只认回收站列表。
    trashViewerIndex.value = null
    if (!activeAlbum.value) {
        return
    }
    if (next === 'favorites') {
        void loadFavorites(activeAlbum.value)
    } else if (next === 'search') {
        // 检索页签与媒体页共用资产列表，切过去先按当前关键词取一次结果。
        void loadAssets(activeAlbum.value)
    } else if (next === 'trash') {
        void loadTrash(activeAlbum.value)
    } else if (next === 'tags') {
        void loadAlbumTags(activeAlbum.value.id)
    }
}

/** 返回相册列表。 */
function goHome(): void {
    // 返回相册列表即取消在途的跨视图落位。
    cancelReveal()
    activeAlbum.value = null
    resetAssetPages()
    filters.value.tagIds = []
    clearTagFilterNames()
    clearForHome()
    clearTrashForHome()
    viewerIndex.value = null
    trashViewerIndex.value = null
}

/** 重试当前视图。 */
function retry(): void {
    if (activeAlbum.value && tab.value === 'favorites') {
        favoritesLoaded.value = false
        void loadFavorites(activeAlbum.value)
        return
    }
    if (activeAlbum.value && tab.value === 'trash') {
        trashLoaded.value = false
        void loadTrash(activeAlbum.value)
        return
    }
    if (activeAlbum.value) {
        void loadAssets(activeAlbum.value)
        return
    }
    void loadAlbums()
}

/**
 * 重命名完成后刷新相册列表并同步当前相册。
 *
 * @param album 更新后的相册
 * @returns 无
 */
async function onAlbumRenamed(album: AlbumSummary): Promise<void> {
    await loadAlbums()
    if (activeAlbum.value?.id === album.id) {
        activeAlbum.value = album
    }
}

/**
 * 相册创建完成后刷新列表并打开新相册。
 *
 * @param album 新相册
 * @returns 无
 */
async function onAlbumCreated(album: AlbumSummary): Promise<void> {
    await loadAlbums()
    openAlbum(album)
}

/**
 * 处理相册设置更新。
 *
 * @param album 更新后的相册
 * @returns 无
 */
async function onAlbumUpdated(album: AlbumSummary): Promise<void> {
    activeAlbum.value = album
    await loadAlbums()
}

/**
 * 处理相册移除。
 *
 * @param albumId 被移除的相册 ID
 * @returns 无
 */
async function onAlbumRemoved(albumId: string): Promise<void> {
    if (activeAlbum.value?.id === albumId) {
        goHome()
    }
    await loadAlbums()
}

/**
 * 处理资产标签保存。
 *
 * @returns 无
 */
async function onAssetTagsSaved(): Promise<void> {
    tagEditorSeq.value = null
    invalidateGlobalTags()
    if (activeAlbum.value) {
        await refreshAssets()
    }
}

/**
 * 处理重复与相似分组的清理结果。
 *
 * @returns 无
 */
async function onGroupsChanged(): Promise<void> {
    await refreshAssets()
}

/**
 * 打开标签编辑器。
 *
 * @param seq 资产序号
 * @returns 无
 */
function openTagEditor(seq: number): void {
    tagEditorSeq.value = seq
}

/**
 * 全选当前已加载的卡片（多页作品按合并后的代表资产计）。
 *
 * @returns 无
 */
function onSelectAll(): void {
    onGridSelection(mergedAssets.value.map((asset) => asset.id))
}

/** 取消选择：清空选中项并收起批量弹窗。 */
function onBatchCleared(): void {
    clearSelection()
    closeBatchDialogs()
}

/**
 * 批量重命名完成：提示结果，刷新列表并退出批量模式。
 *
 * @param count 影响的资产数量
 * @returns 无
 */
async function onBatchRenamed(count: number): Promise<void> {
    notifySuccess(t('batch.done', { count }))
    await onBatchDone()
}

/**
 * 批量打标签完成：提示结果，刷新列表与全局标签缓存并退出批量模式。
 *
 * @param count 影响的资产数量
 * @returns 无
 */
async function onBatchTagged(count: number): Promise<void> {
    notifySuccess(
        t(batchTagMode.value === 'remove' ? 'batch.untagDone' : 'batch.tagDone', { count }),
    )
    invalidateGlobalTags()
    await ensureGlobalTags(true)
    await onBatchDone()
}

/**
 * 批量操作完成后的统一收尾。
 *
 * @returns 无
 */
async function onBatchDone(): Promise<void> {
    clearSelection()
    closeBatchDialogs()
    trashLoaded.value = false
    favoritesLoaded.value = false
    if (!activeAlbum.value) {
        return
    }
    if (tab.value === 'trash') {
        await loadTrash(activeAlbum.value)
        return
    }
    await refreshAssets()
    if (tab.value === 'favorites') {
        await loadFavorites(activeAlbum.value)
    }
}

/**
 * 选中资产的补全完成：只刷新当前列表。
 *
 * 结果提示（含失败页数）已在批量条完成时走右上角成功通知，这里不再重复提示，
 * 也不清空选中项，方便部分失败时用户再点一次。
 *
 * @returns 无
 */
async function onBatchFilled(): Promise<void> {
    await refreshAssets()
}

/**
 * 处理回收站清空结果。
 *
 * @returns 无
 */
async function onTrashPurged(): Promise<void> {
    trashAssets.value = []
    trashLoaded.value = true
    await refreshAssets()
}

/**
 * 打开资产查看器。
 *
 * @param index 资产下标
 * @returns 无
 */
function openViewer(index: number): void {
    viewerIndex.value = index
}

/**
 * 从回收站打开查看器。
 *
 * @param index 回收站列表下标
 * @returns 无
 */
function openTrashViewer(index: number): void {
    trashViewerIndex.value = index
}

/**
 * 相册详情优先消费「后退」：先回相册列表，再退到上一个视图。
 *
 * @returns 是否有相册详情被关闭
 */
function onHistoryBack(): boolean {
    if (activeAlbum.value === null) {
        return false
    }
    goHome()
    return true
}

/** 返回拦截的注销函数：页面失活时让位给当前页面。 */
let unregisterHistory: (() => void) | null = null

onActivated(() => {
    unregisterHistory?.()
    unregisterHistory = registerHistoryInterceptor(onHistoryBack)
})

onDeactivated(() => {
    unregisterHistory?.()
    unregisterHistory = null
})

onBeforeUnmount(() => {
    unregisterHistory?.()
    unregisterHistory = null
})

/** 快捷键、跨视图事件、系统唤醒刷新与 KeepAlive 生命周期。 */
useHomeNavigation({
    ready: () => props.ready,
    activeAlbum,
    viewerIndex,
    trashViewerIndex,
    tagEditorSeq,
    contextMenu,
    deleteTarget,
    albumDialogOpen,
    exportOpen,
    loaded,
    loading,
    thumbRevision,
    coverRevision,
    keybindings,
    onFilterTag,
    focusHeaderSearch: () => {
        const header = homeHeaderRef.value
        if (!header) {
            return false
        }
        header.focusSearch()
        return true
    },
    focusAlbumSearch: () => {
        const target = tab.value === 'search' ? searchPanelRef.value : toolbarRef.value
        if (!target) {
            return false
        }
        target.focusSearch()
        return true
    },
    goHome,
    openAlbum,
    openAlbumById,
    revealAsset,
    refreshAssets,
    loadAlbums,
    dispose: () => {
        disposeActions()
        disposeSelection()
    },
})

// 侧栏点击「相册」：无论当前停在相册详情还是列表中部，都回到相册列表首页顶部。
useNavHome({
    view: 'albums',
    reset: () => {
        goHome()
        return resetScrollTop(() => albumListRef.value)
    },
})
</script>

<template>
    <section class="home">
        <HomeHeader
            v-if="!isGlobalAlbum"
            ref="homeHeaderRef"
            :active-album="activeAlbum"
            :tab="tab"
            :album-count="albums.length"
            :tagging="tagging"
            :album-search="albumQuery.search"
            :album-sort="albumQuery.sort"
            :album-direction="albumQuery.direction"
            @home="goHome"
            @create="openCreateAlbum"
            @export="exportOpen = true"
            @import="importDirect"
            @tag="runAiTagging"
            @search="onAlbumSearch"
            @sort-change="onAlbumSortChange"
        >
            <template #album-switch>
                <PxSegmented
                    v-if="activeAlbum && tab === 'groups'"
                    v-model="groupModeValue"
                    class="home__group-switch"
                    size="sm"
                    :items="groupModeItems"
                    :label="t('groups.modeLabel')"
                />
            </template>
            <template #album-tools>
                <AssetToolbar
                    v-if="activeAlbum && tab === 'assets'"
                    ref="toolbarRef"
                    v-model:search="filters.search"
                    v-model:tag-ids="filters.tagIds"
                    :layout="assetLayout"
                    :album-id="activeAlbum.id"
                    @change="applyFilters"
                    @search="onSearchQuery"
                    @update:layout="onPageChange"
                />
            </template>
        </HomeHeader>

        <AlbumTabNav
            v-if="activeAlbum && !isGlobalAlbum"
            :tabs="albumTabs"
            :active="tab"
            @select="selectTab"
        />

        <!-- 标签筛选条：多选标签逐个列出，点 × 只移除该标签，整条可一次清空。 -->
        <div
            v-if="
                activeAlbum &&
                !isGlobalAlbum &&
                (tab === 'assets' || tab === 'favorites') &&
                filters.tagIds.length > 0
            "
            class="home__filter-bar"
            role="group"
            :aria-label="t('tags.filterLabel', { name: tagFilterNamesText.join(', ') })"
        >
            <PxTag
                v-for="(name, index) in tagFilterNamesText"
                :key="filters.tagIds[index]"
                closable
                @close="removeTagFilter(filters.tagIds[index] ?? '')"
            >
                {{ t('tags.filterLabel', { name }) }}
            </PxTag>
            <PxButton type="text" size="small" @click="clearTagFilter">
                {{ t('toolbar.reset') }}
            </PxButton>
        </div>

        <p v-if="indexResult" class="home__index-result" role="status">{{ indexResult }}</p>
        <p v-if="actionError" class="home__fill-error" role="alert">{{ actionError }}</p>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="retry"
        />
        <PxStatePanel
            v-else-if="loading && !activeAlbum"
            tone="loading"
            :title="t('common.loading')"
        />

        <GlobalAlbumPanel v-else-if="isGlobalAlbum" :ready="props.ready" @back="goHome" />

        <Transition v-else name="home-swap" mode="out-in">
            <div
                v-if="activeAlbum"
                :key="`album-${activeAlbum.id}`"
                ref="assetAreaRef"
                class="album-view"
            >
                <!-- 每个页面独占一块内容区：切换只换当前页，滚动位置各自记忆。 -->
                <div
                    v-if="tab === 'assets' || tab === 'favorites'"
                    class="asset-page"
                    :class="{
                        'asset-page--enter': pageEntering,
                        'asset-page--drop': assetDropActive,
                    }"
                    :data-px-drop-import="assetDropEnabled ? 'true' : undefined"
                    @dragenter="onAssetDragEnter"
                    @dragover="onAssetDragOver"
                    @dragleave="onAssetDragLeave"
                    @drop="onAssetDrop"
                >
                    <PxStatePanel v-if="loading" tone="grid" :title="t('common.loading')" />
                    <AlbumAssetPanel
                        v-else
                        :layout="assetLayout"
                        :items="mergedAssets"
                        :has-more="
                            tab === 'favorites' ? favoritesCursor !== null : assetCursor !== null
                        "
                        :loading-more="loadingMore"
                        :thumb-revision="thumbRevision"
                        :album-id="activeAlbum.id"
                        :total="displayAssetTotal"
                        :selected-ids="selectedIds"
                        :start-index="displayAssetStart"
                        @open="openMergedViewer"
                        @favorite="toggleFavorite"
                        @remove="requestDelete"
                        @selection-change="onGridSelection"
                        @context-menu="openAssetMenu"
                        @load-more="tab === 'favorites' ? loadMoreFavorites() : loadMoreAssets()"
                        @seek="onGridSeek"
                    />
                    <!-- 拖放高亮覆盖层：不拦截指针，投放仍由 asset-page 处理。 -->
                    <div
                        v-if="assetDropActive"
                        class="asset-page__drop"
                        :title="t('assets.dropHint')"
                        aria-hidden="true"
                    >
                        {{ assetDropText }}
                    </div>
                </div>
                <!-- 检索页签与资产页签共用同一个当前页面，切换同样走页面切换器。 -->
                <div
                    v-else-if="tab === 'search'"
                    class="asset-page"
                    :class="{ 'asset-page--enter': pageEntering }"
                >
                    <AlbumSearchPanel
                        ref="searchPanelRef"
                        v-model:search="filters.search"
                        v-model:semantic="filters.semantic"
                        :layout="assetLayout"
                        :items="assets"
                        :searching="searching"
                        :has-more="assetCursor !== null"
                        :loading-more="loadingMore"
                        :thumb-revision="thumbRevision"
                        :album-id="activeAlbum.id"
                        :total="assetTotal ?? undefined"
                        :selected-ids="selectedIds"
                        :start-index="assetStart"
                        @update:layout="onPageChange"
                        @open="openViewer"
                        @favorite="toggleFavorite"
                        @remove="requestDelete"
                        @selection-change="onGridSelection"
                        @context-menu="openAssetMenu"
                        @search="onSearchQuery"
                        @load-more="loadMoreAssets()"
                        @seek="seekAssets($event)"
                    />
                </div>
                <GroupBoard
                    v-else-if="tab === 'groups'"
                    v-model:mode="groupMode"
                    :album-id="activeAlbum.id"
                    @changed="onGroupsChanged"
                />
                <AlbumTagsPanel
                    v-else-if="tab === 'tags'"
                    :album-id="activeAlbum.id"
                    :tags="albumTags"
                    :loading="albumTagsLoading"
                    @filter="filterByTag($event.id, $event.name)"
                    @changed="onAlbumTagsChanged"
                />
                <!-- 回收站固定详情列表，不参与页面切换。 -->
                <AlbumTrashPanel
                    v-else-if="tab === 'trash'"
                    :album-id="activeAlbum.id"
                    :items="trashAssets"
                    :has-more="trashCursor !== null"
                    :loading-more="loadingMore"
                    :thumb-revision="thumbRevision"
                    :total="trashTotal ?? undefined"
                    :selected-seqs="selectedSeqs"
                    :selected-ids="selectedIds"
                    @purged="onTrashPurged"
                    @open="openTrashViewer"
                    @restore="restoreAssetFromTrash"
                    @selection-change="onGridSelection"
                    @context-menu="openAssetMenu"
                    @load-more="loadMoreTrash"
                />
                <AlbumSettingsStack
                    v-else
                    :album="activeAlbum"
                    :ready="props.ready"
                    @updated="onAlbumUpdated"
                    @removed="onAlbumRemoved"
                />
            </div>

            <div v-else ref="albumListRef" v-px-scrollbar :key="'album-list'" class="home__albums">
                <!-- 内容分区：最近照片与收藏，带动首页从「列表」变成「相册首页」。 -->
                <HomeDiscover
                    v-if="!albumQuery.search"
                    ref="discoverRef"
                    @open-asset="openRecentAsset"
                    @open-library="openLibrary"
                />
                <!-- 关键词检索无结果时用「没有匹配的相册」，不要显示成还没建相册。 -->
                <div v-if="albums.length === 0" class="px-empty-fill">
                    <PxEmpty
                        icon="folder"
                        :description="albumQuery.search ? t('albums.emptySearch') : t('home.empty')"
                        :hint="albumQuery.search ? '' : t('home.emptyHint')"
                    >
                        <div v-if="!albumQuery.search" class="home__empty-actions">
                            <PxButton size="small" @click="openCreateAlbum('owned')">
                                {{ t('album.create') }}
                            </PxButton>
                            <PxButton size="small" @click="openCreateAlbum('linked')">
                                {{ t('album.linkFolder') }}
                            </PxButton>
                        </div>
                    </PxEmpty>
                </div>
                <template v-else>
                    <AlbumGrid
                        :albums="albums"
                        :cover-revision="coverRevision"
                        @select="openAlbum"
                        @rename="openRenameAlbum"
                        @remove="openRemoveAlbum"
                        @context-menu="openAlbumMenu"
                        @notice="notifySuccess"
                        @imported="onAlbumImported"
                    />
                    <div v-if="albumCursor" class="home__load-more">
                        <PxButton size="small" :loading="albumsLoadingMore" @click="loadMoreAlbums">
                            {{ t('common.more') }}
                        </PxButton>
                    </div>
                </template>
            </div>
        </Transition>

        <BatchActionBar
            v-if="
                activeAlbum &&
                !isGlobalAlbum &&
                (tab === 'assets' || tab === 'search' || tab === 'favorites' || tab === 'trash')
            "
            :album-id="activeAlbum.id"
            :seqs="selectedSeqs"
            :trash="tab === 'trash'"
            :confirm-delete="confirmBeforeDelete"
            :selectable-count="mergedAssets.length"
            @select-all="onSelectAll"
            @cleared="onBatchCleared"
            @done="onBatchDone"
            @filled="onBatchFilled"
            @rename="openBatchRename"
            @tag="openBatchTag"
        />

        <!-- 选中项被清空时弹窗一并收起，避免留下没有目标资产的空弹窗。 -->
        <BatchRenameDialog
            v-if="activeAlbum && selectedSeqs.length > 0"
            :open="batchRenameOpen"
            :album-id="activeAlbum.id"
            :seqs="selectedSeqs"
            @close="batchRenameOpen = false"
            @done="onBatchRenamed"
        />

        <BatchTagDialog
            v-if="activeAlbum && selectedSeqs.length > 0"
            :open="batchTagOpen"
            :album-id="activeAlbum.id"
            :seqs="selectedSeqs"
            :mode="batchTagMode"
            @close="batchTagOpen = false"
            @done="onBatchTagged"
        />

        <HomeAlbumDialogs
            v-model:open="albumDialogOpen"
            :mode="albumDialogMode"
            :create-mode="createMode"
            :album="albumDialogAlbum"
            @created="onAlbumCreated"
            @renamed="onAlbumRenamed"
            @removed="onAlbumRemoved"
        />

        <ExportDialog
            v-if="activeAlbum"
            :album-id="activeAlbum.id"
            :open="exportOpen"
            :seqs="selectedSeqs.length > 0 ? selectedSeqs : undefined"
            @close="exportOpen = false"
        />

        <ViewerOverlay
            v-if="viewerIndex !== null"
            :items="tab === 'favorites' ? favorites : assets"
            :index="viewerIndex"
            :album-id="activeAlbum?.id ?? undefined"
            @update:index="viewerIndex = $event"
            @close="viewerIndex = null"
            @request-more="tab === 'favorites' ? loadMoreFavorites() : loadMoreAssets()"
            @edit-tags="openTagEditor"
            @favorite="toggleFavorite"
            @remove="requestDelete"
            @tags-changed="onAssetTagsSaved"
        />

        <ViewerOverlay
            v-if="trashViewerIndex !== null && activeAlbum"
            :items="trashAssets"
            :index="trashViewerIndex"
            trash
            @update:index="trashViewerIndex = $event"
            @close="trashViewerIndex = null"
            @restore="restoreFromTrashViewer"
        />

        <AssetTagEditor
            v-if="activeAlbum"
            :album-id="activeAlbum.id"
            :seq="tagEditorSeq"
            :open="tagEditorSeq !== null"
            @close="tagEditorSeq = null"
            @saved="onAssetTagsSaved"
        />

        <AssetDeleteDialog
            :open="deleteTarget !== null"
            :confirm-loading="deleting"
            :tone="viewerIndex !== null || trashViewerIndex !== null ? 'media' : 'default'"
            @confirm="confirmDelete"
            @cancel="deleteTarget = null"
        />

        <PxContextMenu
            :open="contextMenu !== null"
            :x="contextMenu?.x ?? 0"
            :y="contextMenu?.y ?? 0"
            :items="menuItems"
            @select="handleMenuSelect"
            @close="contextMenu = null"
        />
    </section>
</template>

<style scoped>
.home {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

.home__filter-bar {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: 0 var(--px-page-gutter) var(--px-space-8);
}

.home__load-more {
    display: flex;
    justify-content: center;
    padding: var(--px-space-16) 0;
}

.home__empty-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--px-space-8);
}

/* 筛选条沿用扁平风：1px 描边 + 底色明度差，无阴影。 */
.home__filter-bar :deep(.ant-tag) {
    margin: 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
}

.home__filter-bar :deep(.ant-tag-close-icon) {
    color: var(--px-color-text-3);
}

.home__filter-bar :deep(.ant-tag-close-icon:hover) {
    color: var(--px-color-text-1);
}

.home__index-result {
    margin: 0;
    padding: var(--px-space-4) var(--px-page-gutter) 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

/* 补全失败：与成功提示同一行位置，改用危险色并要求读屏立即播报。 */
.home__fill-error {
    margin: 0;
    padding: var(--px-space-4) var(--px-page-gutter) 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

/* 资产页面容器：三个页面共用同一块内容区，切换时整块淡入并上移 6px。 */
.asset-page {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

/* 拖放高亮：只覆盖资产区域，不改动卡片自身的投放态。 */
.asset-page__drop {
    position: absolute;
    inset: var(--px-space-8);
    z-index: 3;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 2px dashed var(--px-color-brand);
    border-radius: var(--px-radius-16);
    background: color-mix(in srgb, var(--px-color-brand) 10%, var(--px-color-bg-1));
    color: var(--px-color-brand);
    font-size: var(--px-font-size-14);
    font-weight: 500;
    pointer-events: none;
}

.asset-page--enter {
    animation: asset-page-enter 160ms var(--px-ease-standard) both;
}

@keyframes asset-page-enter {
    from {
        opacity: 0;
        transform: translateY(6px);
    }
}

@media (prefers-reduced-motion: reduce) {
    .asset-page--enter {
        animation: none;
    }
}

.album-view {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
}

/* 列表与相册详情互换：先出后进，两套滚动容器不会同时占位。 */
.home-swap-enter-active,
.home-swap-leave-active {
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-slow) var(--px-ease-emphasized);
}

.home-swap-leave-active {
    transition-duration: var(--px-motion-fast), var(--px-motion-fast);
}

.home-swap-enter-from {
    opacity: 0;
    transform: translate3d(0, 8px, 0);
}

.home-swap-leave-to {
    opacity: 0;
    transform: translate3d(0, -6px, 0);
}

.home__albums {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    overflow-y: auto;
}

@media (prefers-reduced-motion: reduce) {
    .home-swap-enter-active,
    .home-swap-leave-active {
        transition: opacity var(--px-motion-fast) linear;
    }

    .home-swap-enter-from,
    .home-swap-leave-to {
        transform: none;
    }
}
</style>
