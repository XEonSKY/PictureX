import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, type Ref } from 'vue'
import type { AlbumSummary, AssetSummary } from '../../contracts'
import type { AlbumTab } from '../../components/home/types'
import { appEventDetail } from '../app-events'
import { useGlobalTags } from '../global-tags'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'
import { groupPixivAssets } from '../../pixiv/module'
import type { AssetSortDirection, AssetSortField } from '../asset-sort'
import { listAssets } from '../engine'
import { nextAssetPageItems, nextAssetTotal, toggleTagId } from './asset-list'

/** 跨区跳转的页对齐步长：与渲染层资产分页大小保持一致。 */
const assetSeekPage = 200

/** 首页资产筛选条件。 */
export interface HomeFilters {
    /** 关键词 */
    search: string
    /** 标签 ID */
    tagIds: string[]
    /** 只看收藏 */
    favorite: boolean
    /** 排序字段 */
    sort: AssetSortField
    /** 排序方向 */
    direction: AssetSortDirection
}

/** 创建首页资产列表组合式所需的外部状态。 */
export interface UseHomeAssetsOptions {
    /** 当前打开的相册 */
    activeAlbum: Ref<AlbumSummary | null>
    /** 当前相册页签 */
    tab: Ref<AlbumTab>
    /** 资产筛选条件 */
    filters: Ref<HomeFilters>
    /** 列表级加载状态 */
    loading: Ref<boolean>
    /** 列表级错误文案 */
    error: Ref<string | null>
    /** 翻页/静默刷新失败的内联提示 */
    loadMoreError: Ref<string | null>
    /** 列表正在加载下一页 */
    loadingMore: Ref<boolean>
    /** 首页相册列表，用于刷新后同步当前相册摘要 */
    albums: Ref<AlbumSummary[]>
    /** 重新加载首页相册列表 */
    loadAlbums: (quiet?: boolean) => Promise<void>
    /** 打开资产查看器 */
    openViewer: (index: number) => void
    /** 关闭资产查看器 */
    closeViewer: () => void
    /** 清空网格选中项 */
    clearSelection: () => void
}

/** 首页资产与收藏列表组合式。 */
export interface UseHomeAssets {
    /** 媒体页签资产 */
    assets: Ref<AssetSummary[]>
    /** 收藏页签资产 */
    favorites: Ref<AssetSummary[]>
    /** 媒体页游标 */
    assetCursor: Ref<string | null>
    /** 收藏页游标 */
    favoritesCursor: Ref<string | null>
    /** 媒体页窗口在完整列表中的起始下标 */
    assetStart: Ref<number>
    /** 收藏页窗口在完整列表中的起始下标 */
    favoriteStart: Ref<number>
    /** 直接加载媒体页某个下标所在的区域 */
    seekAssets: (index: number) => void
    /** 直接加载收藏页某个下标所在的区域 */
    seekFavorites: (index: number) => void
    /** 媒体页资产总数 */
    assetTotal: Ref<number | null>
    /** 收藏页资产总数 */
    favoriteTotal: Ref<number | null>
    /** 收藏页是否已加载 */
    favoritesLoaded: Ref<boolean>
    /** 当前页签对应的资产列表 */
    currentAssets: Ref<AssetSummary[]>
    /** 按 Pixiv 分组规则合并后的卡片列表 */
    mergedAssets: Ref<AssetSummary[]>
    /** 标签筛选条的显示名 */
    tagFilterNamesText: Ref<string[]>
    /** 从合并卡片打开原始资产队列 */
    openMergedViewer: (index: number) => void
    /** 加载媒体页资产 */
    loadAssets: (album: AlbumSummary, append?: boolean, quiet?: boolean) => Promise<void>
    /** 加载收藏页资产 */
    loadFavorites: (album: AlbumSummary, append?: boolean, quiet?: boolean) => Promise<void>
    /** 记录并启动打开相册后的首批资产请求 */
    startAssetLoad: (album: AlbumSummary) => Promise<void>
    /** 加载下一页媒体资产 */
    loadMoreAssets: () => void
    /** 加载下一页收藏资产 */
    loadMoreFavorites: () => void
    /** 刷新当前相册资产并保留已加载页数 */
    refreshAssets: () => Promise<void>
    /** 后台任务/图库事件后的轻量刷新：只重取当前窗口一页，不重放全部已加载页 */
    refreshAssetsWindow: () => Promise<void>
    /** 应用工具栏筛选 */
    applyFilters: (next: {
        tagIds: string[]
        favorite: boolean
        sort: AssetSortField
        direction: AssetSortDirection
    }) => void
    /** 应用搜索栏的关键词 */
    onSearchQuery: (query: { search: string }) => void
    /** 按标签筛选当前相册 */
    filterByTag: (tagId: string, tagName: string) => void
    /** 清除标签筛选 */
    clearTagFilter: () => void
    /** 清空标签筛选条的显示名缓存 */
    clearTagFilterNames: () => void
    /** 移除单个标签筛选 */
    removeTagFilter: (id: string) => void
    /** 处理查看器双击标签的筛选事件 */
    onFilterTag: (event: Event) => void
    /** 定位资产序号并打开查看器 */
    revealAsset: (seq: number) => Promise<void>
    /** 离开相册时清空收藏与游标 */
    resetForAlbum: () => void
    /** 回到相册列表时清空资产与游标 */
    clearForHome: () => void
    /** 取消在途的跨视图落位 */
    cancelReveal: () => void
}

/**
 * 管理首页资产与收藏列表：分页、筛选、检索、跨视图落位与标签筛选。
 *
 * @param options 相册、页签、筛选条件与共享加载状态
 * @returns 资产列表状态与操作方法
 */
export function useHomeAssets(options: UseHomeAssetsOptions): UseHomeAssets {
    const {
        activeAlbum,
        tab,
        filters,
        loading,
        error,
        loadMoreError,
        loadingMore,
        albums,
        loadAlbums,
        openViewer,
        closeViewer,
        clearSelection,
    } = options
    // 资产数组只做整页替换/尾部追加，浅响应避免为每条摘要建立深层 Proxy。
    const assets = shallowRef<AssetSummary[]>([])
    const favorites = shallowRef<AssetSummary[]>([])
    const assetCursor = ref<string | null>(null)
    const favoritesCursor = ref<string | null>(null)
    const assetStart = ref(0)
    const favoriteStart = ref(0)
    const assetTotal = ref<number | null>(null)
    const favoriteTotal = ref<number | null>(null)
    const favoritesLoaded = ref(false)
    /** 标签筛选条要展示的名称，按标签 ID 缓存，避免筛选后名称丢失。 */
    const tagFilterNames = ref<Record<string, string>>({})
    /** 全局标签缓存，用于把工具栏下拉选中的标签 ID 还原成名称。 */
    const { items: globalTags } = useGlobalTags()
    /** 标签 ID → 标签索引，避免筛选条逐个 find 造成 O(筛选数 × 标签总数)。 */
    const globalTagsById = computed(() => new Map(globalTags.value.map((tag) => [tag.id, tag])))
    /** 资产请求序号，用于丢弃过期响应。 */
    let assetRequestId = 0
    /** 收藏请求序号，用于丢弃过期响应。 */
    let favoriteRequestId = 0
    /** 最近一次首批资产请求；跨视图落位要等它完成后再找目标资产。 */
    let assetLoad: Promise<void> | null = null
    /** 跨视图落位的请求序号：连续跳转时只保留最后一次。 */
    let revealToken = 0

    /** 当前页签对应的资产列表。 */
    const currentAssets = computed(() =>
        tab.value === 'favorites' ? favorites.value : assets.value,
    )

    /** 当前页签的列表游标：为 null 表示已取到末尾。 */
    const currentCursor = computed(() =>
        tab.value === 'favorites' ? favoritesCursor.value : assetCursor.value,
    )

    /** 当前页签在完整列表中的原始资产总数；尚未取到时为 null。 */
    const currentTotal = computed(() =>
        tab.value === 'favorites' ? favoriteTotal.value : assetTotal.value,
    )

    /**
     * 当前页签是否已完整加载。
     *
     * 多 P 合并会让卡片数与原始资产数不一致；只有完整列表才能给出精确的
     * 卡片总数与卡片下标，虚拟滚动才能按卡片空间计算画布高度和跳转位置。
     * 分批加载的大相册保持原始资产下标，不合并，避免窗口内合并比例变化
     * 导致虚拟列表起点、总数与实际内容错位（滚动条跳转后空白或逐页补数）。
     */
    const allAssetsLoaded = computed(() => {
        const total = currentTotal.value
        if (total !== null) {
            return currentAssets.value.length >= total
        }
        return currentCursor.value === null
    })

    /** 相册视图卡片：完整加载时把同一 Pixiv 作品的多页合并成一张，其余按原始资产展示。 */
    const mergedAssets = computed(() =>
        allAssetsLoaded.value ? groupPixivAssets(currentAssets.value) : currentAssets.value,
    )

    /** 当前标签筛选用到的显示名；优先用双击标签带来的名称，其次查全局标签库。 */
    const tagFilterNamesText = computed(() =>
        filters.value.tagIds.map(
            (id) => tagFilterNames.value[id] ?? globalTagsById.value.get(id)?.displayName ?? id,
        ),
    )

    /** 列表来源：媒体页与收藏页共用同一套分页、游标与错误处理。 */
    type ListKind = 'assets' | 'favorites'

    /** 按列表来源隔离的取消控制器：媒体页与收藏页互不打断在途请求。 */
    const listAborts: Record<ListKind, AbortController | null> = {
        assets: null,
        favorites: null,
    }

    /**
     * 中止指定列表的在途请求并让其过期响应丢弃。
     *
     * @param kind 列表来源
     * @returns 无
     */
    function abortList(kind: ListKind): void {
        listAborts[kind]?.abort()
        listAborts[kind] = null
        listStateOf(kind).bump()
        loadingMore.value = false
    }

    /** 离开相册/卸载时中止全部在途列表请求，避免响应回写已离开的视图。 */
    function abortAllLists(): void {
        abortList('assets')
        abortList('favorites')
    }

    /**
     * 取某一页列表的状态与请求序号。
     *
     * @param kind 列表来源
     * @returns 引用集合与序号辅助函数
     */
    function listStateOf(kind: ListKind): {
        items: Ref<AssetSummary[]>
        cursor: Ref<string | null>
        start: Ref<number>
        total: Ref<number | null>
        bump: () => number
        isCurrent: (id: number) => boolean
    } {
        return kind === 'favorites'
            ? {
                  items: favorites,
                  cursor: favoritesCursor,
                  start: favoriteStart,
                  total: favoriteTotal,
                  bump: () => ++favoriteRequestId,
                  isCurrent: (id) => id === favoriteRequestId,
              }
            : {
                  items: assets,
                  cursor: assetCursor,
                  start: assetStart,
                  total: assetTotal,
                  bump: () => ++assetRequestId,
                  isCurrent: (id) => id === assetRequestId,
              }
    }

    /**
     * 加载一页资产列表。
     *
     * 媒体页与收藏页只差一个 `favorite` 参数，分页、游标、静默刷新、错误与合并
     * 逻辑全部共用；避免两个分支各自演化后行为分叉。
     *
     * @param kind 列表来源
     * @param album 相册摘要
     * @param append 是否追加下一页
     * @param quiet 静默刷新，不切换加载态
     * @param offset 直接加载的起始下标；省略时从 0 或游标开始
     * @param prepend 是否把按 offset 取回的一页拼接到当前窗口前面（向上续页）
     * @returns 无
     */
    async function loadList(
        kind: ListKind,
        album: AlbumSummary,
        append = false,
        quiet = false,
        offset?: number,
        prepend = false,
    ): Promise<void> {
        if (
            kind === 'favorites' &&
            !append &&
            !quiet &&
            offset === undefined &&
            favoritesLoaded.value
        ) {
            return
        }
        const state = listStateOf(kind)
        if (!append && offset === undefined) {
            loadMoreError.value = null
        }
        if (append) {
            if (!state.cursor.value || loadingMore.value) {
                return
            }
            loadingMore.value = true
        } else if (offset !== undefined) {
            // 跨区跳转：保留旧内容直到新窗口到达，滚动条不闪回顶部。
            if (loadingMore.value) {
                return
            }
            loadingMore.value = true
        } else {
            if (!quiet) {
                loading.value = true
            }
            error.value = null
            state.cursor.value = null
            // 新加载取代进行中的追加请求，追加的 finally 不再重置该标志
            loadingMore.value = false
        }
        const requestId = state.bump()
        // 连续输入/切筛选时旧请求还在跑，先 abort 省掉引擎侧的无效计算；只中止同一列表。
        listAborts[kind]?.abort()
        const abort = new AbortController()
        listAborts[kind] = abort
        try {
            const page = await listAssets(album.id, {
                ...(append && state.cursor.value ? { cursor: state.cursor.value } : {}),
                ...(offset !== undefined && !append ? { offset } : {}),
                search: filters.value.search || undefined,
                ...(filters.value.tagIds.length > 0 ? { tagIds: filters.value.tagIds } : {}),
                favorite: kind === 'favorites' || filters.value.favorite || undefined,
                sort: filters.value.sort,
                direction: filters.value.direction,
                signal: abort.signal,
            })
            // 连续输入时只保留最后一次检索结果
            if (!state.isCurrent(requestId)) {
                return
            }
            if (!append && offset !== undefined) {
                state.start.value = offset
                state.items.value = prepend ? [...page.items, ...state.items.value] : page.items
            } else {
                state.items.value = nextAssetPageItems(state.items.value, page.items, append)
                if (!append) {
                    state.start.value = 0
                }
            }
            state.cursor.value = page.nextCursor
            state.total.value = nextAssetTotal(state.total.value, page.total, page.items.length)
            if (kind === 'favorites') {
                favoritesLoaded.value = true
            }
        } catch (caught) {
            if (state.isCurrent(requestId)) {
                if (append || offset !== undefined || quiet) {
                    loadMoreError.value = describeIpcError(caught, t('common.error'))
                } else {
                    error.value = describeIpcError(caught, t('common.error'))
                }
            }
        } finally {
            if (listAborts[kind] === abort) {
                listAborts[kind] = null
            }
            if (state.isCurrent(requestId)) {
                loadingMore.value = false
                if (!quiet) {
                    loading.value = false
                }
            }
        }
    }

    /**
     * 加载媒体页资产。
     *
     * @param album 相册摘要
     * @param append 是否追加下一页
     * @param quiet 静默刷新，不切换加载态
     * @param offset 直接加载的起始下标；省略时从 0 或游标开始
     * @returns 无
     */
    function loadAssets(
        album: AlbumSummary,
        append = false,
        quiet = false,
        offset?: number,
    ): Promise<void> {
        return loadList('assets', album, append, quiet, offset)
    }

    /**
     * 记录并启动打开相册后的首批资产请求。
     *
     * @param album 相册摘要
     * @returns 首批请求完成
     */
    function startAssetLoad(album: AlbumSummary): Promise<void> {
        assetLoad = loadAssets(album)
        return assetLoad
    }

    /**
     * 加载收藏页资产。
     *
     * @param album 相册摘要
     * @param append 是否追加下一页
     * @param quiet 静默刷新，不切换加载态
     * @param offset 直接加载的起始下标；省略时从 0 或游标开始
     * @returns 无
     */
    function loadFavorites(
        album: AlbumSummary,
        append = false,
        quiet = false,
        offset?: number,
    ): Promise<void> {
        return loadList('favorites', album, append, quiet, offset)
    }

    /**
     * 加载下一页媒体资产。
     *
     * @returns 无
     */
    function loadMoreAssets(): void {
        if (activeAlbum.value) {
            void loadAssets(activeAlbum.value, true)
        }
    }

    /**
     * 加载下一页收藏资产。
     *
     * @returns 无
     */
    function loadMoreFavorites(): void {
        if (activeAlbum.value) {
            void loadFavorites(activeAlbum.value, true)
        }
    }

    /**
     * 直接加载某一页某个下标所在的区域。
     *
     * 目标已经在当前窗口内时不做任何事；否则一次取回目标页并替换窗口，
     * 大相册上拖动滚动条不必逐页补齐。
     *
     * @param kind 列表来源
     * @param index 完整列表中的目标下标
     * @returns 无
     */
    function seekList(kind: ListKind, index: number): void {
        const album = activeAlbum.value
        if (!album) {
            return
        }
        const state = listStateOf(kind)
        const target = Math.max(0, Math.floor(index))
        if (target >= state.start.value && target < state.start.value + state.items.value.length) {
            return
        }
        // 按页对齐：拖到列表底部时也能取到完整一页，而不是只剩最后一条。
        const pageStart = Math.floor(target / assetSeekPage) * assetSeekPage
        // 向上滚动到窗口顶部时只把上一页拼到窗口前面，保留当前窗口的瓦片与已解码缩略图；
        // 只有真正跨区跳转（例如拖动滚动条）才整窗替换。
        const prepend =
            target < state.start.value &&
            target >= Math.max(0, state.start.value - assetSeekPage) &&
            pageStart < state.start.value
        void loadList(kind, album, false, false, pageStart, prepend)
    }

    /**
     * 直接加载媒体页某个下标所在的区域。
     *
     * @param index 完整列表中的目标下标
     * @returns 无
     */
    function seekAssets(index: number): void {
        seekList('assets', index)
    }

    /**
     * 直接加载收藏页某个下标所在的区域。
     *
     * @param index 完整列表中的目标下标
     * @returns 无
     */
    function seekFavorites(index: number): void {
        seekList('favorites', index)
    }

    /** 正在进行的资产刷新；同一时刻只允许一轮，避免任务事件叠加出请求风暴。 */
    let refreshInFlight: Promise<void> | null = null
    /** 在途刷新期间又收到刷新：结束后最多补跑一轮轻量窗口刷新。 */
    let refreshQueued = false
    /** 排队中的刷新是否需要保留已加载页（显式用户动作）。 */
    let refreshQueuedPreserve = false

    /**
     * 执行一轮资产刷新。
     *
     * @param preserveLoaded 是否重放并保留全部已加载页；后台任务事件只取当前窗口一页
     * @returns 无
     */
    async function runAssetRefresh(preserveLoaded: boolean): Promise<void> {
        const album = activeAlbum.value
        if (!album) {
            return
        }
        const loadedCount = preserveLoaded ? assets.value.length : 0
        await loadAssets(album, false, !preserveLoaded, assetStart.value)
        // 追加补页时若某轮无新增（请求失败只置 error，或空页仍回游标），条件会持续成立而以
        // 微任务速度死循环重发同一 IPC 请求；这里用「无新增即退出 + 轮次上限」兜底（UI-03）。
        let previousLength = assets.value.length
        let rounds = 0
        while (
            preserveLoaded &&
            assets.value.length < loadedCount &&
            assetCursor.value &&
            !loadingMore.value
        ) {
            await loadAssets(album, true)
            if (assets.value.length === previousLength) {
                break
            }
            previousLength = assets.value.length
            rounds += 1
            if (rounds >= 200) {
                break
            }
        }
        // 后台窗口刷新不再无条件重拉整张相册列表；仅用户显式全量刷新时同步摘要。
        if (preserveLoaded) {
            await loadAlbums()
            const current = albums.value.find((item) => item.id === album.id)
            if (current) {
                activeAlbum.value = current
            }
        }
    }

    /**
     * 刷新当前相册资产并保留已加载页数。
     *
     * 保留筛选条件与已加载页数，刷新后分页与滚动位置不丢失。
     *
     * @returns 无
     */
    function refreshAssets(): Promise<void> {
        if (refreshInFlight !== null) {
            refreshQueued = true
            refreshQueuedPreserve = true
            return refreshInFlight
        }
        const task = runAssetRefresh(true).finally(() => {
            refreshInFlight = null
            if (refreshQueued) {
                const preserve = refreshQueuedPreserve
                refreshQueued = false
                refreshQueuedPreserve = false
                void (preserve ? refreshAssets() : refreshAssetsWindow())
            }
        })
        refreshInFlight = task
        return task
    }

    /**
     * 后台任务/图库事件后的轻量刷新：只重取当前窗口一页。
     *
     * 大相册上已加载几十页时，逐页重放会被任务完成事件反复触发（实测数千次 listAssets），
     * 因此自动刷新只替换当前窗口，把完整重放留给显式用户动作。
     *
     * @returns 无
     */
    function refreshAssetsWindow(): Promise<void> {
        if (refreshInFlight !== null) {
            refreshQueued = true
            return refreshInFlight
        }
        const task = runAssetRefresh(false).finally(() => {
            refreshInFlight = null
            if (refreshQueued) {
                const preserve = refreshQueuedPreserve
                refreshQueued = false
                refreshQueuedPreserve = false
                void (preserve ? refreshAssets() : refreshAssetsWindow())
            }
        })
        refreshInFlight = task
        return task
    }

    /**
     * 应用工具栏筛选。
     *
     * @param next 标签、收藏与排序条件
     * @returns 无
     */
    function applyFilters(next: {
        tagIds: string[]
        favorite: boolean
        sort: AssetSortField
        direction: AssetSortDirection
    }): void {
        // 关键词由工具栏筛选卡维护，这里只合并标签、收藏与排序
        filters.value = { ...filters.value, ...next }
        assetTotal.value = null
        favoriteTotal.value = null
        if (!activeAlbum.value) {
            return
        }
        if (tab.value === 'favorites') {
            favoritesLoaded.value = false
            void loadFavorites(activeAlbum.value)
            return
        }
        void loadAssets(activeAlbum.value)
    }

    /**
     * 执行检索：有关键词时按文件名与标签查询，清空后恢复普通分页列表。
     *
     * @param query 搜索栏回传的关键词
     * @returns 无
     */
    function onSearchQuery(query: { search: string }): void {
        filters.value.search = query.search
        assetTotal.value = null
        favoriteTotal.value = null
        const album = activeAlbum.value
        if (!album) {
            return
        }
        if (tab.value === 'favorites') {
            favoritesLoaded.value = false
            void loadFavorites(album, false, true)
            return
        }
        if (tab.value === 'assets') {
            void loadAssets(album, false, true)
        }
    }

    /**
     * 按标签筛选当前相册资产：切到媒体页签、清空选中并重新取第一页。
     *
     * 与关键词检索、仅收藏可叠加：这里只改标签，其余筛选条件保持原样。
     *
     * @param tagId 标签 ID
     * @param tagName 标签显示名，用于筛选条
     * @returns 无
     */
    function filterByTag(tagId: string, tagName: string): void {
        const album = activeAlbum.value
        if (!album || !tagId) {
            return
        }
        tagFilterNames.value = { ...tagFilterNames.value, [tagId]: tagName }
        // 工具栏只在媒体页签挂载；已挂载时它的 watch 会回传筛选并重载。
        const toolbarMounted = tab.value === 'assets'
        const next = toggleTagId(filters.value.tagIds, tagId)
        tab.value = 'assets'
        clearSelection()
        filters.value.tagIds = next
        assetTotal.value = null
        favoriteTotal.value = null
        if (!toolbarMounted) {
            void loadAssets(album)
        }
    }

    /**
     * 清除标签筛选，回到当前页签的其余筛选条件。
     *
     * 只需清空双向绑定的标签，工具栏的 watch 会自行回传并重新取数。
     *
     * @returns 无
     */
    function clearTagFilter(): void {
        if (filters.value.tagIds.length === 0) {
            return
        }
        filters.value.tagIds = []
        assetTotal.value = null
        favoriteTotal.value = null
        reloadAfterTagFilterChange()
    }

    /**
     * 清空标签筛选条的显示名缓存。
     *
     * @returns 无
     */
    function clearTagFilterNames(): void {
        tagFilterNames.value = {}
    }

    /**
     * 从当前标签筛选中移除一个标签。
     *
     * @param id 标签 ID
     * @returns 无
     */
    function removeTagFilter(id: string): void {
        filters.value.tagIds = filters.value.tagIds.filter((value) => value !== id)
        assetTotal.value = null
        favoriteTotal.value = null
        reloadAfterTagFilterChange()
    }

    /**
     * 标签筛选条变更后重载当前页签。
     *
     * 媒体页签由已挂载的 AssetToolbar watch 负责重载；收藏页签没有工具栏，必须自己触发。
     *
     * @returns 无
     */
    function reloadAfterTagFilterChange(): void {
        const album = activeAlbum.value
        if (!album || tab.value !== 'favorites') {
            return
        }
        favoritesLoaded.value = false
        void loadFavorites(album, false, true)
    }

    /**
     * 接收查看器双击标签的筛选意图：关闭查看器并应用标签筛选。
     *
     * @param event 自定义事件，detail 携带相册与标签信息
     * @returns 无
     */
    function onFilterTag(event: Event): void {
        const detail = appEventDetail<'px:filter-tag'>(event)
        if (!detail || !detail.tagId) {
            return
        }
        const album = activeAlbum.value
        // 只处理当前相册（或未指明相册）的标签，避免串到别的相册。
        if (!album || (detail.albumId && detail.albumId !== album.id)) {
            return
        }
        closeViewer()
        filterByTag(detail.tagId, detail.tagName)
    }

    /**
     * 从合并卡片的索引打开原始资产队列。
     *
     * @param index 合并列表下标
     * @returns 无
     */
    function openMergedViewer(index: number): void {
        const target = mergedAssets.value[index]
        if (!target) {
            return
        }
        const sourceIndex = currentAssets.value.findIndex((asset) => asset.id === target.id)
        if (sourceIndex >= 0) {
            openViewer(sourceIndex)
        }
    }

    /**
     * 在当前相册里定位某个资产序号并打开查看器。
     *
     * 目标资产可能落在尚未加载的分页里，因此先等首批请求完成，再逐页续拉到命中为止；
     * 相册关闭、切换相册或再次发起落位时，本次请求作废。
     *
     * @param seq 目标资产序号
     * @returns 无
     */
    async function revealAsset(seq: number): Promise<void> {
        const token = ++revealToken
        const album = activeAlbum.value
        if (!album) {
            return
        }
        if (assetLoad) {
            await assetLoad.catch(() => undefined)
        }
        if (token !== revealToken || activeAlbum.value?.id !== album.id) {
            return
        }
        // 当前窗口可能已跳到相册中部：先回第一批，再按游标向下找目标序号。
        if (assetStart.value > 0) {
            assetLoad = loadAssets(album, false, false, 0)
            await assetLoad.catch(() => undefined)
            if (token !== revealToken || activeAlbum.value?.id !== album.id) {
                return
            }
        }
        // 目标资产可能在首批之后：续页直到命中或没有更多。
        for (let guard = 0; guard < 50; guard += 1) {
            const index = assets.value.findIndex((asset) => asset.seq === seq)
            if (index >= 0) {
                openViewer(index)
                return
            }
            if (!assetCursor.value || loadingMore.value) {
                return
            }
            assetLoad = loadAssets(album, true)
            await assetLoad.catch(() => undefined)
            if (token !== revealToken || activeAlbum.value?.id !== album.id) {
                return
            }
        }
    }

    /**
     * 离开相册时清空收藏与游标。
     *
     * @returns 无
     */
    function resetForAlbum(): void {
        abortAllLists()
        favorites.value = []
        favoritesLoaded.value = false
        favoritesCursor.value = null
        favoriteTotal.value = null
        favoriteStart.value = 0
        assetCursor.value = null
        assetTotal.value = null
        assetStart.value = 0
    }

    /**
     * 回到相册列表时清空资产与游标。
     *
     * @returns 无
     */
    function clearForHome(): void {
        abortAllLists()
        assets.value = []
        assetCursor.value = null
        assetStart.value = 0
        favorites.value = []
        favoritesCursor.value = null
        favoriteStart.value = 0
    }

    // 组件卸载/作用域销毁时中止在途请求，迟到响应不再写入 ref。
    if (getCurrentScope()) {
        onScopeDispose(() => {
            abortAllLists()
            cancelReveal()
        })
    }

    /**
     * 取消在途的跨视图落位。
     *
     * @returns 无
     */
    function cancelReveal(): void {
        revealToken += 1
        assetLoad = null
    }

    return {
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
        favoritesLoaded,
        currentAssets,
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
    }
}
