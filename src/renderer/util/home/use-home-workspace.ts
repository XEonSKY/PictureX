/**
 * 相册页工作区：相册/全局图库的视图状态、数据组合式、批量动作、对话框与导航接线。
 *
 * 入口组件只保留模板与事件绑定，列表取数、增删改查、历史返回与跨视图落位都在这里。
 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { Ref } from 'vue'
import { looseAlbumRootPath, type AlbumSummary } from '../../contracts'
import type { PxSegmentedItem } from '../../design-system/components/types.ts'
import type { AlbumTab } from '../../components/home/types'
import { useAssetPages, type AssetLayout } from '../asset-layout'
import { useAssetSort } from '../asset-sort'
import { APP_EVENTS, appEventDetail, dispatchAppEvent } from '../app-events'
import { importableMediaExtensions } from '../../contracts'
import { startImport, verifyLinkedAlbum } from '../engine'
import { ensureGlobalTags, invalidateGlobalTags } from '../global-tags'
import { useAssetDrop } from './use-asset-drop'
import { registerHistoryInterceptor } from '../history'
import { useHomeAssetActions } from './use-home-actions'
import { useHomeAlbums } from './use-home-albums'
import { useHomeAssets, type HomeFilters } from './use-home-assets'
import { useHomeDrop } from './use-home-drop'
import { useHomeMenu } from './use-home-menu'
import { useHomeNavigation } from './use-home-navigation'
import { useHomeSelection } from './use-home-selection'
import { useHomeTags } from './use-home-tags'
import { useHomeTrash } from './use-home-trash'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'
import { notifyError, notifySuccess } from '../notify'
import { usePreferences } from '../preferences'
import { resetScrollTop, useNavHome } from '../use-nav-home'
import { hasActiveTask, refreshTaskIndicator } from '../task-indicator'

/** 工作区宿主回调。 */
export interface HomeWorkspaceOptions {
    /** 引擎是否就绪。 */
    readonly ready: () => boolean
    /** 导入已开始。 */
    readonly onImportStarted: () => void
    /** 页头实例，供快捷键聚焦相册搜索框。 */
    readonly homeHeaderRef: Ref<{ focusSearch: () => void } | null>
    /** 首页内容分区实例，导入完成后主动刷新最近照片。 */
    readonly discoverRef: Ref<{ refresh: () => void } | null>
    /** 工具栏实例，用于聚焦工具栏搜索框。 */
    readonly toolbarRef: Ref<{ focusSearch: () => void } | null>
    /** 资产页面容器。 */
    readonly assetAreaRef: Ref<HTMLElement | null>
    /** 相册列表滚动容器。 */
    readonly albumListRef: Ref<HTMLElement | null>
}

/**
 * 创建相册页工作区。
 *
 * @param options 宿主回调
 * @returns 模板需要的全部状态、计算属性与事件处理器
 */
export function useHomeWorkspace(options: HomeWorkspaceOptions) {
    const { homeHeaderRef, discoverRef, toolbarRef, assetAreaRef, albumListRef } = options
    /** 列表级加载状态，相册与资产列表共用。 */
    const loading = ref(false)
    /** 列表级错误文案，相册与资产列表共用。 */
    const error = ref<string | null>(null)
    /** 翻页/静默刷新失败的内联提示；不替换当前列表。 */
    const loadMoreError = ref<string | null>(null)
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
    let albumReloadTimer: ReturnType<typeof setTimeout> | null = null
    let assetReloadTimer: ReturnType<typeof setTimeout> | null = null
    let libraryListening = false

    /** 合并短时间内的多次资产列表刷新，避免每个变更事件都回放全部已加载页。 */
    function scheduleAssetsReload(): void {
        if (assetReloadTimer !== null) {
            return
        }
        assetReloadTimer = setTimeout(() => {
            assetReloadTimer = null
            void refreshAssetsWindow()
        }, 300)
    }

    /**
     * 合并短时间内的多次相册列表刷新。
     *
     * @returns 无
     */
    function scheduleAlbumsReload(): void {
        if (albumReloadTimer !== null) {
            return
        }
        albumReloadTimer = setTimeout(() => {
            albumReloadTimer = null
            void loadAlbums(true)
        }, 300)
    }

    function onLibraryChanged(event: Event): void {
        const detail = appEventDetail<'px:library-changed'>(event)
        if (!detail) {
            return
        }
        if (detail.kind === 'asset.field') {
            // 收藏/重命名等单字段更新已由本地动作就地更新，不重置分页也不重取整页。
            return
        }
        scheduleAlbumsReload()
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
        if (detail.kind === 'album.updated') {
            // 相册元数据（名称、封面、Pixiv 模式）变化只需刷新相册列表，当前资产无需重取。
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
        // 保留已加载页数与起始偏移；多个连续事件合并为一次刷新。
        scheduleAssetsReload()
    }

    function bindLibraryListener(): void {
        if (libraryListening) {
            return
        }
        libraryListening = true
        window.addEventListener(APP_EVENTS.libraryChanged, onLibraryChanged)
    }

    function unbindLibraryListener(): void {
        if (albumReloadTimer !== null) {
            clearTimeout(albumReloadTimer)
            albumReloadTimer = null
        }
        if (assetReloadTimer !== null) {
            clearTimeout(assetReloadTimer)
            assetReloadTimer = null
        }
        if (!libraryListening) {
            return
        }
        libraryListening = false
        window.removeEventListener(APP_EVENTS.libraryChanged, onLibraryChanged)
    }

    onMounted(bindLibraryListener)
    onActivated(bindLibraryListener)
    onDeactivated(unbindLibraryListener)

    onBeforeUnmount(() => {
        unbindLibraryListener()
        dispatchAppEvent(APP_EVENTS.albumOpen, false)
    })

    /** 当前打开的是全局相册：内容为全库媒体与全局标签，不再走相册资产流水线。 */
    const isGlobalAlbum = computed<boolean>(() => {
        const album = activeAlbum.value
        return album !== null && album.kind === 'linked' && album.rootPath === looseAlbumRootPath
    })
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
    } = useHomeAlbums({ loading, error, loadMoreError })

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
        refreshAssetsWindow,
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
        loadMoreError,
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
     * 模块可能把同一作品的多个分P 合成一张卡片；窗口下标与画布高度都在卡片空间里计算，
     * 而引擎分页按原始资产计数，因此两处需要按比例换算。
     */
    const mergedScale = computed<number>(() =>
        currentAssets.value.length > 0 ? mergedAssets.value.length / currentAssets.value.length : 1,
    )

    /** 卡片空间里的窗口起点。 */
    const displayAssetStart = computed<number>(() =>
        Math.round(
            (tab.value === 'favorites' ? favoriteStart.value : assetStart.value) *
                mergedScale.value,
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
    } = useHomeTrash({ activeAlbum, loading, error, loadMoreError, loadingMore })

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
        toggleFavorite,
        requestDelete,
        confirmDelete,
        restoreAssetFromTrash,
        restoreFromTrashViewer,
    } = useHomeAssetActions({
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
            options.onImportStarted()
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
        if (hasActiveTask('import', album.id)) {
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
            if (hasActiveTask('import', album.id)) {
                return
            }
            await startImport(album.id, primary, rest, { onDuplicate: 'auto' })
            await refreshTaskIndicator()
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
    const assetDropText = computed<string>(() => t('assets.dropRelease'))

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
    async function openAlbumById(albumId: number): Promise<AlbumSummary | null> {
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
    async function openRecentAsset(payload: { albumId: number; seq: number }): Promise<void> {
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
    async function onAlbumRemoved(albumId: number): Promise<void> {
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
        ready: () => options.ready(),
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
        focusHeaderSearch: () => {
            const header = homeHeaderRef.value
            if (!header) {
                return false
            }
            header.focusSearch()
            return true
        },
        focusAlbumSearch: () => {
            const target = toolbarRef.value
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
        refreshAssetsWindow,
        loadAlbums,
        dispose: () => {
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

    return {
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
        loading,
        error,
        loadMoreError,
        loadingMore,
        displayAssetTotal,
        displayAssetStart,
        onGridSeek,
        onAlbumTagsChanged,
        loadAlbums,
        loadMoreAlbums,
        onAlbumSearch,
        onAlbumSortChange,
        openCreateAlbum,
        openRenameAlbum,
        openRemoveAlbum,
        isGlobalAlbum,
        activeAlbum,
        tab,
        groupMode,
        groupModeItems,
        groupModeValue,
        viewerIndex,
        trashViewerIndex,
        tagEditorSeq,
        thumbRevision,
        confirmBeforeDelete,
        keybindings,
        filters,
        assets,
        favorites,
        assetCursor,
        favoritesCursor,
        assetStart,
        favoriteStart,
        assetTotal,
        favoriteTotal,
        currentAssets,
        favoritesLoaded,
        mergedAssets,
        tagFilterNamesText,
        openMergedViewer,
        loadAssets,
        loadFavorites,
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
        seekAssets,
        trashAssets,
        trashCursor,
        trashTotal,
        trashLoaded,
        trashAssetsLoaded: trashLoaded,
        loadTrash,
        loadMoreTrash,
        albumTags,
        albumTagsLoading,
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
        deleteTarget,
        deleting,
        toggleFavorite,
        requestDelete,
        confirmDelete,
        restoreAssetFromTrash,
        restoreFromTrashViewer,
        contextMenu,
        menuItems,
        openAssetMenu,
        openAlbumMenu,
        handleMenuSelect,
        exportOpen,
        importDirect,
        assetDropActive,
        assetDropEnabled,
        assetDropText,
        onAssetDragEnter,
        onAssetDragOver,
        onAssetDragLeave,
        onAssetDrop,
        assetLayout,
        pageEntering,
        onPageChange,
        openAlbum,
        openRecentAsset,
        openLibrary,
        onAlbumImported,
        selectTab,
        goHome,
        retry,
        onAlbumRenamed,
        onAlbumCreated,
        onAlbumUpdated,
        onAlbumRemoved,
        onAssetTagsSaved,
        onGroupsChanged,
        openTagEditor,
        onSelectAll,
        onBatchCleared,
        onBatchRenamed,
        onBatchTagged,
        onBatchDone,
        onBatchFilled,
        onTrashPurged,
        openViewer,
        openTrashViewer,
    }
}
