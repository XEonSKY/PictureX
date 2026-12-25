import { computed, ref, watch, type Ref } from 'vue'
import { looseAlbumRootPath, type AlbumPage, type AlbumSummary } from '../../contracts'
import type { AlbumListDirection, AlbumListSort } from '../api/albums'
import { listAlbums, warmThumbnails } from '../engine'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'
import { createResource, invalidateResource } from '../resource'
import { pickThumbnailSize, useDevicePixelRatio } from '../thumbnail-lod'

/** 首页相册列表的检索与排序条件；进入相册再返回列表时保留。 */
interface HomeAlbumQuery {
    /** 名称关键词 */
    search: string
    /** 排序字段 */
    sort: AlbumListSort
    /** 排序方向 */
    direction: AlbumListDirection
}

/** 相册增删改对话框的模式。 */
type HomeAlbumDialogMode = 'create' | 'rename' | 'remove'

/** 创建首页相册列表组合式所需的外部状态。 */
export interface UseHomeAlbumsOptions {
    /** 列表级加载状态，与资产列表共用同一个状态位 */
    loading: Ref<boolean>
    /** 列表级错误文案，与资产列表共用同一个错误位 */
    error: Ref<string | null>
    /** 翻页失败的内联提示；不覆盖整页错误态 */
    loadMoreError: Ref<string | null>
}

/** 首页相册列表组合式。 */
export interface UseHomeAlbums {
    /** 已加载的相册 */
    albums: Ref<AlbumSummary[]>
    /** 相册列表游标；为空表示没有更多 */
    albumCursor: Ref<string | null>
    /** 相册列表正在加载下一页 */
    albumsLoadingMore: Ref<boolean>
    /** 检索与排序条件 */
    albumQuery: Ref<HomeAlbumQuery>
    /** 是否已完成首批加载 */
    loaded: Ref<boolean>
    /** 相册封面缩略图版本号，补图后递增以触发重取 */
    coverRevision: Ref<number>
    /** 相册对话框是否可见 */
    albumDialogOpen: Ref<boolean>
    /** 当前打开的相册对话框模式 */
    albumDialogMode: Ref<HomeAlbumDialogMode>
    /** 新建时的相册形态：新建相册或关联文件夹 */
    createMode: Ref<'owned' | 'linked'>
    /** 重命名或移除的目标相册 */
    albumDialogAlbum: Ref<AlbumSummary | null>
    /** 从第一页加载相册列表 */
    loadAlbums: (quiet?: boolean) => Promise<void>
    /** 追加下一页相册 */
    loadMoreAlbums: () => Promise<void>
    /** 应用列表页关键词 */
    onAlbumSearch: (search: string) => void
    /** 应用列表页排序 */
    onAlbumSortChange: (next: { sort: AlbumListSort; direction: AlbumListDirection }) => void
    /** 打开新建相册对话框 */
    openCreateAlbum: (mode?: 'owned' | 'linked') => void
    /** 打开重命名相册对话框 */
    openRenameAlbum: (album: AlbumSummary) => void
    /** 打开移除相册确认框 */
    openRemoveAlbum: (album: AlbumSummary) => void
}

/** 相册第一页的取数结果；保留原始异常，错误文案与直接请求时一致。 */
type AlbumFirstPage =
    | { readonly ok: true; readonly page: AlbumPage }
    | { readonly ok: false; readonly caught: unknown }

/**
 * 管理首页相册列表：分页、检索、排序、封面临时档与增删改对话框。
 *
 * @param options 与资产列表共用的加载与错误状态
 * @returns 相册列表状态与操作方法
 */
export function useHomeAlbums(options: UseHomeAlbumsOptions): UseHomeAlbums {
    const { loading, error, loadMoreError } = options
    const albums = ref<AlbumSummary[]>([])
    const albumCursor = ref<string | null>(null)
    const albumsLoadingMore = ref(false)
    const albumQuery = ref<HomeAlbumQuery>({
        search: '',
        sort: 'updated',
        direction: 'desc',
    })
    /** 相册列表请求序号，用于丢弃过期响应。 */
    let albumRequestId = 0
    /** 封面预热运行的取消控制器：新一轮列表加载开始时中止上一轮。 */
    let coverWarmAbort: AbortController | null = null
    const loaded = ref(false)
    const devicePixelRatio = useDevicePixelRatio()
    const coverRevision = ref(0)
    const coverWarmSize = computed(() => pickThumbnailSize(devicePixelRatio.value, 320))
    const albumDialogOpen = ref(false)
    const albumDialogMode = ref<HomeAlbumDialogMode>('create')
    const createMode = ref<'owned' | 'linked'>('owned')
    const albumDialogAlbum = ref<AlbumSummary | null>(null)

    /** 首页相册第一页缓存；每次重新取第一页前显式失效。 */
    const albumFirstPage = createResource<AlbumFirstPage>('home.albums.firstPage', async () => {
        try {
            return {
                ok: true,
                page: await listAlbums({
                    search: albumQuery.value.search || undefined,
                    sort: albumQuery.value.sort,
                    direction: albumQuery.value.direction,
                }),
            }
        } catch (caught) {
            return { ok: false, caught }
        }
    })

    /**
     * 预热相册封面的高分辨率档；失败保持基础档。
     *
     * @param items 首页展示的相册
     * @returns 无
     */
    async function ensureCoverThumbnails(items: AlbumSummary[]): Promise<void> {
        // 封面预热是逐册 IPC：串行提交会让首屏按「相册数 × 往返耗时」累积延迟。
        // 这里保持 3 路并发，既不淹没引擎的缩略图队列，也避免整轮串行等待。
        coverWarmAbort?.abort()
        const abort = new AbortController()
        coverWarmAbort = abort
        const targets = items.filter(
            (album) =>
                album.coverSeq &&
                album.coverUrls &&
                // 全局相册的封面来自别的相册，按它自己的 albumId 预热只会写错分区。
                !(album.kind === 'linked' && album.rootPath === looseAlbumRootPath),
        )
        let generated = 0
        let cursor = 0
        const worker = async (): Promise<void> => {
            while (cursor < targets.length) {
                const album = targets[cursor]
                cursor += 1
                if (!album?.coverSeq) {
                    continue
                }
                try {
                    const result = await warmThumbnails(
                        album.id,
                        coverWarmSize.value,
                        [album.coverSeq],
                        abort.signal,
                    )
                    generated += result.queued
                } catch {
                    // 封面无法预热时保持基础档
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()))
        if (generated > 0) {
            coverRevision.value += 1
        }
    }

    /**
     * 读取首页相册列表。
     *
     * 关键词、排序与方向来自 albumQuery，每次调用都是从第一页重新取数；
     * 搜索与排序用静默刷新，不切到加载骨架，输入时列表不会整体闪烁。
     *
     * @param quiet 是否静默刷新
     * @returns 无
     */
    async function loadAlbums(quiet = false): Promise<void> {
        if (!quiet) {
            loading.value = true
        }
        error.value = null
        loadMoreError.value = null
        const requestId = ++albumRequestId
        // 条件已变或手动刷新：先让缓存失效，再经资源层统一发起请求。
        invalidateResource('home.albums.firstPage')
        try {
            const result = await albumFirstPage.ensure()
            // 连续输入或快速切换排序时只保留最后一次请求的结果。
            if (requestId !== albumRequestId) {
                return
            }
            if (result === null) {
                error.value = t('common.error')
                return
            }
            if (!result.ok) {
                error.value = describeIpcError(result.caught, t('common.error'))
                return
            }
            albums.value = result.page.items
            albumCursor.value = result.page.nextCursor
            loaded.value = true
            // 封面版本只在预热真写出新缩略图时推进（见 ensureCoverThumbnails）：
            // 静默刷新等无新产物的轮次不再触发 60 张封面重取重解码。
            void ensureCoverThumbnails(result.page.items)
        } finally {
            if (requestId === albumRequestId) {
                loading.value = false
            }
        }
    }

    /**
     * 追加下一页相册。
     *
     * 相册卡片不需要虚拟滚动；用显式「更多」按钮即可覆盖 60 个以上的场景。
     *
     * @returns 无
     */
    async function loadMoreAlbums(): Promise<void> {
        if (albumsLoadingMore.value || !albumCursor.value) {
            return
        }
        albumsLoadingMore.value = true
        const requestId = albumRequestId
        try {
            const page = await listAlbums({
                search: albumQuery.value.search || undefined,
                sort: albumQuery.value.sort,
                direction: albumQuery.value.direction,
                cursor: albumCursor.value,
            })
            if (requestId !== albumRequestId) {
                return
            }
            albums.value = [...albums.value, ...page.items]
            albumCursor.value = page.nextCursor
            void ensureCoverThumbnails(page.items)
        } catch (caught) {
            // 过期请求（搜索/切换后）不得再写错误（UI-25）。
            if (requestId !== albumRequestId) {
                return
            }
            loadMoreError.value = describeIpcError(caught, t('common.error'))
        } finally {
            if (requestId === albumRequestId) {
                albumsLoadingMore.value = false
            }
        }
    }

    /**
     * 应用列表页关键词：条件变化后重置分页并从第一页重新加载。
     *
     * @param search 关键词（页头已去掉首尾空白）
     * @returns 无
     */
    function onAlbumSearch(search: string): void {
        if (albumQuery.value.search === search) {
            return
        }
        albumQuery.value = { ...albumQuery.value, search }
        void loadAlbums(true)
    }

    /**
     * 应用列表页排序：字段或方向变化后从第一页重新加载。
     *
     * @param next 排序字段与方向
     * @returns 无
     */
    function onAlbumSortChange(next: { sort: AlbumListSort; direction: AlbumListDirection }): void {
        if (albumQuery.value.sort === next.sort && albumQuery.value.direction === next.direction) {
            return
        }
        albumQuery.value = { ...albumQuery.value, ...next }
        void loadAlbums(true)
    }

    /**
     * 打开新建相册对话框。
     *
     * @param mode 新建形态：在文件夹内创建相册，或关联已有文件夹
     * @returns 无
     */
    function openCreateAlbum(mode: 'owned' | 'linked' = 'owned'): void {
        albumDialogAlbum.value = null
        albumDialogMode.value = 'create'
        createMode.value = mode
        albumDialogOpen.value = true
    }

    /**
     * 打开重命名相册对话框。
     *
     * @param album 目标相册
     * @returns 无
     */
    function openRenameAlbum(album: AlbumSummary): void {
        albumDialogAlbum.value = album
        albumDialogMode.value = 'rename'
        albumDialogOpen.value = true
    }

    /**
     * 打开移除相册确认框。
     *
     * @param album 目标相册
     * @returns 无
     */
    function openRemoveAlbum(album: AlbumSummary): void {
        albumDialogAlbum.value = album
        albumDialogMode.value = 'remove'
        albumDialogOpen.value = true
    }

    watch(coverWarmSize, () => {
        if (albums.value.length > 0) {
            void ensureCoverThumbnails(albums.value)
        }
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
        loadAlbums,
        loadMoreAlbums,
        onAlbumSearch,
        onAlbumSortChange,
        openCreateAlbum,
        openRenameAlbum,
        openRemoveAlbum,
    }
}
