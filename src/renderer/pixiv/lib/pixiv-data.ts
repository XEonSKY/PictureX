import { computed, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import type {
    PixivAuthorDetail,
    PixivBookmarksResult,
    PixivFeedKind,
    PixivOnlineWork,
    PixivRankingMode,
    PixivSearchTarget,
    PixivTagDetail,
    PixivWorkSummary,
} from '../../contracts'
import {
    getPixivAuthor,
    getPixivStatus,
    getPixivTag,
    listPixivAuthorOnlineWorks,
    listPixivFeed,
    listPixivTagOnlineWorks,
    listPixivWorks,
    refreshPixivAuthorProfile,
    refreshPixivTagProfile,
    searchPixivWorks,
    setPixivBookmarks,
    setPixivFollowing,
    type PixivSearchSort,
    type PixivWorkSort,
} from '../api/pixiv'
import { EngineRequestError } from '../../util/api/core'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import { createResource, invalidateResource } from '../../util/resource'
import { mergeIncrementalItems } from './pixiv-merge'

/**
 * 一页列表数据。
 *
 * 本地作品、在线作品、搜索与推荐流的分页响应形状一致，组合式只按这三项处理。
 */
interface PixivDataPage<T> {
    /** 当前页数据 */
    items: T[]
    /** 下一页游标；没有更多时为 null */
    nextCursor: string | null
    /** 完整总数；在线接口不返回 */
    total?: number
}

/**
 * 列表数据状态。
 *
 * 组件只读取这些 ref 与两个方法，分页、错误文案与资源失效都在数据层完成。
 */
interface PixivListData<T> {
    /** 已加载数据 */
    items: Ref<T[]>
    /** 完整总数；接口未返回时退化为已加载数量 */
    total: Ref<number>
    /** 下一页游标 */
    nextCursor: Ref<string | null>
    /** 首屏加载中 */
    loading: Ref<boolean>
    /** 追加页加载中 */
    loadingMore: Ref<boolean>
    /** 失败文案 */
    error: Ref<string | null>
    /** 最近一次失败的原始异常 */
    errorCause: Ref<unknown>
    /**
     * 重新读取第一页。
     *
     * @param options refresh 为 true 时跳过每日在线缓存强制回源
     */
    reload: (options?: { refresh?: boolean }) => Promise<void>
    /**
     * 增量刷新：重读第一页，已加载条目原位更新，新条目插到头部。
     *
     * 不重置游标、不清空列表，供数据变化信号使用；失败时保留已加载内容。
     */
    refreshLatest: () => Promise<void>
    /** 追加下一页 */
    loadMore: () => Promise<void>
    /** 清空列表并取消在途请求 */
    reset: () => void
    /** 读取当前请求代次，供 seek 等定点查询在响应回来后校验是否过期 */
    getGeneration: () => number
}

/** 第一页资源的返回形状：保留原始异常，登录引导等判断才能拿到错误码。 */
type PixivFirstPage<T> =
    | { readonly ok: true; readonly page: PixivDataPage<T> }
    | { readonly ok: false; readonly caught: unknown }

/**
 * 创建一份由资源缓存承载的分页列表。
 *
 * 第一页走 `createResource`：刷新前先失效资源，读取因此必然落到真实请求；
 * 追加页仍单独请求，避免把整段历史塞进一个缓存值。
 *
 * @param key 资源键，按 `pixiv.<领域>.firstPage` 命名
 * @param fetchPage 按游标取一页数据的函数
 * @param keyOf 取条目唯一键，增量合并时用于去重
 * @returns 分页列表状态与方法
 */
function usePixivListData<T>(
    key: string,
    fetchPage: (cursor: string | undefined, refresh?: boolean) => Promise<PixivDataPage<T>>,
    keyOf: (item: T) => string,
): PixivListData<T> {
    /** 下一次读取第一页是否强制回源；由 reload 设置并在请求开始时消费。 */
    let nextRefresh = false
    const resource = createResource<PixivFirstPage<T>>(key, async () => {
        const refresh = nextRefresh
        nextRefresh = false
        try {
            return { ok: true, page: await fetchPage(undefined, refresh) }
        } catch (caught) {
            return { ok: false, caught }
        }
    })

    const items = ref([]) as Ref<T[]>
    const total = ref(0)
    const nextCursor = ref<string | null>(null)
    const loading = ref(false)
    const loadingMore = ref(false)
    const error = ref<string | null>(null)
    const errorCause = ref<unknown>(null)
    /** 请求代次：刷新与重置都会递增，过期响应不再写回。 */
    let generation = 0

    /**
     * 读取第一页。
     *
     * @returns 无
     */
    async function reload(options: { refresh?: boolean } = {}): Promise<void> {
        const current = ++generation
        loading.value = true
        loadingMore.value = false
        error.value = null
        errorCause.value = null
        nextRefresh = options.refresh === true
        // 每次显式刷新都让第一页缓存失效，重新进入列表时不会拿到上一次会话的旧数据。
        invalidateResource(key)
        const result = await resource.ensure()
        if (current !== generation) {
            return
        }
        loading.value = false
        if (result === null) {
            error.value = t('common.error')
            return
        }
        if (!result.ok) {
            errorCause.value = result.caught
            error.value = describeIpcError(result.caught, t('common.error'))
            return
        }
        items.value = result.page.items
        nextCursor.value = result.page.nextCursor
        total.value = result.page.total ?? result.page.items.length
    }

    /**
     * 增量刷新第一页。
     *
     * 只把第一页覆盖到的条目原位更新，并把新增条目插到头部；不动游标与已加载页，
     * 因此底部还能继续翻页、滚动位置也不会跳。列表为空时按首次加载处理。
     *
     * @returns 无
     */
    async function refreshLatest(): Promise<void> {
        if (loading.value || loadingMore.value) {
            return
        }
        const current = generation
        const loaded = new Set(items.value.map(keyOf))
        try {
            const first = await fetchPage(undefined)
            if (current !== generation) {
                return
            }
            if (items.value.length === 0) {
                items.value = first.items
                nextCursor.value = first.nextCursor
                total.value = first.total ?? first.items.length
                return
            }
            // 新数据可能超过一页：继续向后取，直到碰到已加载条目或没有下一页。
            // 只用于补齐头部新增，已加载尾部游标保持不变。
            let incoming = first.items
            let cursor = first.nextCursor
            let scanned = 1
            while (
                cursor !== null &&
                scanned < 20 &&
                incoming.length > 0 &&
                !incoming.some((item) => loaded.has(keyOf(item)))
            ) {
                const next = await fetchPage(cursor)
                if (current !== generation) {
                    return
                }
                incoming = [...incoming, ...next.items]
                cursor = next.nextCursor
                scanned += 1
            }
            items.value = mergeIncrementalItems(items.value, incoming, { keyOf })
            total.value = first.total ?? Math.max(total.value, items.value.length)
        } catch (caught) {
            if (current === generation) {
                // 增量刷新失败保留已加载内容，但要让界面能提示本次刷新未成功。
                errorCause.value = caught
                error.value = describeIpcError(caught, t('common.error'))
            }
        }
    }

    /**
     * 追加下一页。
     *
     * @returns 无
     */
    async function loadMore(): Promise<void> {
        const cursor = nextCursor.value
        // 首屏在途、追加页在途或没有游标时不再发请求，触底连发只会命中同一游标。
        if (cursor === null || loadingMore.value || loading.value) {
            return
        }
        const current = generation
        loadingMore.value = true
        try {
            const page = await fetchPage(cursor)
            if (current !== generation) {
                return
            }
            items.value = [...items.value, ...page.items]
            // 无进展即停：上游把同一个游标还回来，或这一页什么都没给。
            const stalled =
                page.items.length === 0 || (page.nextCursor !== null && page.nextCursor === cursor)
            nextCursor.value = stalled ? null : page.nextCursor
            total.value = page.total ?? total.value
        } catch (caught) {
            if (current === generation) {
                errorCause.value = caught
                error.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (current === generation) {
                loadingMore.value = false
            }
        }
    }

    /**
     * 清空列表并取消在途请求。
     *
     * @returns 无
     */
    function reset(): void {
        generation += 1
        items.value = []
        total.value = 0
        nextCursor.value = null
        loading.value = false
        loadingMore.value = false
        error.value = null
        errorCause.value = null
        invalidateResource(key)
    }

    return {
        items,
        total,
        nextCursor,
        loading,
        loadingMore,
        error,
        errorCause,
        reload,
        refreshLatest,
        loadMore,
        reset,
        getGeneration: () => generation,
    }
}

/**
 * 作品库列表的刷新与查询来源。
 */
export interface PixivWorksDataOptions {
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: () => number
    /** 排序列 */
    sort: () => PixivWorkSort
    /** 排序方向 */
    direction: () => 'asc' | 'desc'
    /** 查询条件变化前的复位（清空选择等） */
    onReset?: () => void
    /** 每次读取第一页时调用（让列表回到顶部） */
    onReload?: () => void
    /** 第一页读取完成（成功或失败）后调用 */
    onLoaded?: () => void
}

/**
 * 作品库列表数据。
 */
export interface PixivWorksData extends PixivListData<PixivWorkSummary> {
    /**
     * 批量写入或取消收藏，并同步已加载卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    bookmark: (illustIds: string[], bookmarked: boolean) => Promise<PixivBookmarksResult>
    /**
     * 按绝对偏移读取一页并替换当前窗口。
     *
     * @param offset 目标作品在完整排序中的下标
     * @returns 无
     */
    seek: (offset: number) => Promise<void>
}

/**
 * 本地作品库列表。
 *
 * 分页、错误文案与刷新信号都由数据层承担；组件只保留排序、选择与展示。
 *
 * @param options 刷新信号、排序与回调
 * @returns 列表数据与收藏动作
 */
export function usePixivWorksData(options: PixivWorksDataOptions): PixivWorksData {
    const list = usePixivListData<PixivWorkSummary>(
        'pixiv.works.firstPage',
        (cursor) =>
            listPixivWorks({
                ...(cursor ? { cursor } : {}),
                sort: options.sort(),
                direction: options.direction(),
                // 本地作品库展示本地库里的全部记录，不要求已经下载了文件。
            }),
        (work) => work.illustId,
    )

    /** 跳转查询令牌：并发 seek 时只允许最后一次响应写回。 */
    let seekToken = 0

    /**
     * 读取第一页并通知宿主。
     *
     * @returns 无
     */
    async function reload(refreshOptions: { refresh?: boolean } = {}): Promise<void> {
        options.onReload?.()
        await list.reload(refreshOptions)
        options.onLoaded?.()
    }

    /**
     * 批量写入收藏并同步卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    async function bookmark(
        illustIds: string[],
        bookmarked: boolean,
    ): Promise<PixivBookmarksResult> {
        const result = await setPixivBookmarks(illustIds, bookmarked)
        const done = new Set(result.bookmarked)
        list.items.value = list.items.value.map((work) =>
            done.has(work.illustId) ? { ...work, bookmarked } : work,
        )
        return result
    }

    /**
     * 按绝对偏移读取一页并替换当前窗口，供滚动条跳转使用。
     *
     * @param offset 目标下标
     * @returns 无
     */
    async function seek(offset: number): Promise<void> {
        const current = list.getGeneration()
        const token = ++seekToken
        list.loading.value = true
        list.error.value = null
        try {
            const page = await listPixivWorks({
                limit: 60,
                offset: Math.max(0, Math.floor(offset)),
                sort: options.sort(),
                direction: options.direction(),
                // 与首屏同一口径：本地库里的全部作品。
            })
            if (current !== list.getGeneration() || token !== seekToken) {
                return
            }
            list.items.value = page.items
            list.total.value = page.total
            list.nextCursor.value = page.nextCursor
        } catch (caught) {
            if (current === list.getGeneration() && token === seekToken) {
                list.error.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (current === list.getGeneration() && token === seekToken) {
                list.loading.value = false
            }
        }
    }

    // 排序是真正的查询条件变化：整表重载并回到顶部。
    watch(
        [options.sort, options.direction],
        () => {
            options.onReset?.()
            void reload()
        },
        { flush: 'sync' },
    )

    // 数据变化只做增量合并：新作品插到头部，已加载内容、游标与滚动位置都保留。
    watch(
        () => options.revision(),
        () => {
            if (list.items.value.length === 0) {
                options.onReset?.()
                void reload()
                return
            }
            void list.refreshLatest()
        },
    )

    return { ...list, reload, bookmark, seek }
}

/**
 * 按作者或标签筛选的本地作品列表参数。
 */
export interface PixivLocalWorksDataOptions {
    /** 筛选维度 */
    kind: () => 'author' | 'tag'
    /** 作者 ID 或标签原文 */
    id: () => string
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: () => number
    /** 查询条件变化前的复位 */
    onReset?: () => void
    /** 每次读取第一页时调用 */
    onReload?: () => void
}

/**
 * 作者页 / 标签页的本地作品列表。
 *
 * @param options 筛选条件、刷新信号与回调
 * @returns 列表数据与收藏动作
 */
export function usePixivLocalWorksData(options: PixivLocalWorksDataOptions): PixivWorksData {
    const list = usePixivListData<PixivWorkSummary>(
        `pixiv.local.${options.kind()}.${options.id()}.firstPage`,
        (cursor) =>
            listPixivWorks({
                ...(cursor ? { cursor } : {}),
                ...(options.kind() === 'author'
                    ? { authorId: options.id() }
                    : { tag: options.id() }),
            }),
        (work) => work.illustId,
    )

    /** 跳转查询令牌：并发 seek 时只允许最后一次响应写回。 */
    let seekToken = 0

    /**
     * 读取第一页并通知宿主。
     *
     * @returns 无
     */
    async function reload(refreshOptions: { refresh?: boolean } = {}): Promise<void> {
        options.onReload?.()
        await list.reload(refreshOptions)
    }

    /**
     * 批量写入收藏并同步卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    async function bookmark(
        illustIds: string[],
        bookmarked: boolean,
    ): Promise<PixivBookmarksResult> {
        const result = await setPixivBookmarks(illustIds, bookmarked)
        const done = new Set(result.bookmarked)
        list.items.value = list.items.value.map((work) =>
            done.has(work.illustId) ? { ...work, bookmarked } : work,
        )
        return result
    }

    /**
     * 按绝对偏移读取一页并替换当前窗口。
     *
     * @param offset 目标下标
     * @returns 无
     */
    async function seek(offset: number): Promise<void> {
        const current = list.getGeneration()
        const token = ++seekToken
        list.loading.value = true
        list.error.value = null
        try {
            const page = await listPixivWorks({
                limit: 60,
                offset: Math.max(0, Math.floor(offset)),
                ...(options.kind() === 'author'
                    ? { authorId: options.id() }
                    : { tag: options.id() }),
            })
            if (current !== list.getGeneration() || token !== seekToken) {
                return
            }
            list.items.value = page.items
            list.total.value = page.total
            list.nextCursor.value = page.nextCursor
        } catch (caught) {
            if (current === list.getGeneration() && token === seekToken) {
                list.error.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (current === list.getGeneration() && token === seekToken) {
                list.loading.value = false
            }
        }
    }

    // 作者或标签变化才整体刷新；刷新信号只增量合并，保住已加载页与滚动位置。
    watch(
        [options.kind, options.id],
        () => {
            options.onReset?.()
            void reload()
        },
        { flush: 'sync' },
    )

    watch(
        () => options.revision(),
        () => {
            if (list.items.value.length === 0) {
                options.onReset?.()
                void reload()
                return
            }
            void list.refreshLatest()
        },
    )

    return { ...list, reload, bookmark, seek }
}

/**
 * 作者页 / 标签页的在线作品列表参数。
 */
export interface PixivOnlineDataOptions {
    /** 数据来源：作者作品或标签作品 */
    kind: () => 'author' | 'tag'
    /** 作者 ID 或标签原文 */
    id: () => string
    /** 所在页签是否可见；不可见时不请求上游 */
    active: () => boolean
    /** 查询条件变化前的复位（清空选择等） */
    onReset?: () => void
    /** 每次读取第一页时调用 */
    onReload?: () => void
}

/**
 * 在线作品列表数据。
 */
export interface PixivOnlineData extends PixivListData<PixivOnlineWork> {
    /**
     * 批量写入或取消收藏，并同步已加载卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    bookmark: (illustIds: string[], bookmarked: boolean) => Promise<PixivBookmarksResult>
}

/**
 * 作者页 / 标签页的在线作品列表。
 *
 * 第一次可见时才请求上游；切回已有数据的页签不重复消耗配额。
 *
 * @param options 来源、可见性与回调
 * @returns 列表数据与收藏动作
 */
export function usePixivOnlineData(options: PixivOnlineDataOptions): PixivOnlineData {
    const list = usePixivListData<PixivOnlineWork>(
        `pixiv.online.${options.kind()}.${options.id()}.firstPage`,
        (cursor, refresh) =>
            options.kind() === 'author'
                ? listPixivAuthorOnlineWorks(options.id(), {
                      ...(cursor ? { cursor } : {}),
                      ...(refresh === true ? { refresh: true } : {}),
                  })
                : listPixivTagOnlineWorks(options.id(), {
                      ...(cursor ? { cursor } : {}),
                      ...(refresh === true ? { refresh: true } : {}),
                  }),
        (work) => work.illustId,
    )

    /**
     * 读取第一页并通知宿主。
     *
     * @returns 无
     */
    async function reload(refreshOptions: { refresh?: boolean } = {}): Promise<void> {
        options.onReload?.()
        await list.reload(refreshOptions)
    }

    /**
     * 批量写入收藏并同步卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    async function bookmark(
        illustIds: string[],
        bookmarked: boolean,
    ): Promise<PixivBookmarksResult> {
        const result = await setPixivBookmarks(illustIds, bookmarked)
        const done = new Set(result.bookmarked)
        list.items.value = list.items.value.map((work) =>
            done.has(work.illustId) ? { ...work, bookmarked } : work,
        )
        return result
    }

    watch(
        [options.kind, options.id],
        () => {
            options.onReset?.()
            list.reset()
            if (options.active()) {
                void reload()
            }
        },
        { flush: 'sync' },
    )

    watch(
        () => options.active(),
        (active) => {
            if (active && list.items.value.length === 0 && !list.loading.value) {
                void reload()
            }
        },
    )

    onMounted(() => {
        if (options.active()) {
            void reload()
        }
    })

    return { ...list, reload, bookmark }
}

/**
 * 在线推荐流参数。
 */
export interface PixivFeedDataOptions {
    /** 当前页签：推荐 / 关注 / 热门 / 最新 */
    kind: () => PixivFeedKind
    /** 排行榜模式，仅 kind=ranking 时生效 */
    mode?: () => PixivRankingMode
    /** 排行榜日期（YYYY-MM-DD），仅 kind=ranking 时生效 */
    date?: () => string
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: () => number
    /** 宿主已知的登录态：未登录时不发必然失败的请求 */
    configured: () => boolean
    /** 是否处于可见象限 */
    active: () => boolean
    /** 页签或刷新信号变化前的复位（清空选择等） */
    onReset?: () => void
    /** 每次读取第一页时调用 */
    onReload?: () => void
}

/**
 * 在线推荐流数据。
 */
export interface PixivFeedData extends PixivListData<PixivOnlineWork> {
    /** 是否需要登录引导 */
    needLogin: Ref<boolean>
    /** 首次可见或切换页签后开始读取 */
    start: () => Promise<void>
    /** 手动刷新：跳过每日缓存强制回源一次 */
    refresh: () => Promise<void>
    /**
     * 打开登录入口前复查一次登录态。
     *
     * @returns 已登录并已重新开始读取时为 true
     */
    retryLogin: () => Promise<boolean>
    /**
     * 批量写入收藏并同步卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    bookmark: (illustIds: string[], bookmarked: boolean) => Promise<PixivBookmarksResult>
}

/**
 * 判断错误是否为「未登录」。
 *
 * 未登录在引擎侧是 UNAVAILABLE（缺凭据），令牌失效是 400/401 类错误，
 * 三种都统一收敛成登录引导，避免把上游错误原文抛给用户。
 *
 * @param caught 捕获到的异常
 * @returns 需要登录时为 true
 */
function isLoginError(caught: unknown): boolean {
    if (!(caught instanceof EngineRequestError)) {
        return false
    }
    // 只有明确登录失效才给登录引导：限流、可恢复网络失败与参数错误都不是登录态问题。
    if (caught.code === 'UNAUTHORIZED') {
        return true
    }
    if (
        caught.code === 'RATE_LIMITED' ||
        caught.code === 'BAD_REQUEST' ||
        caught.code === 'UNAVAILABLE'
    ) {
        return /请先登录|登录已失效|重新登录/.test(caught.message)
    }
    return false
}

/**
 * 在线推荐流。
 *
 * @param options 页签、登录态、可见性与回调
 * @returns 列表数据、登录引导与收藏动作
 */
export function usePixivFeedData(options: PixivFeedDataOptions): PixivFeedData {
    const list = usePixivListData<PixivOnlineWork>(
        'pixiv.feed.firstPage',
        (cursor, refresh) =>
            listPixivFeed(options.kind(), {
                limit: 30,
                mode: options.mode?.() ?? 'day',
                ...(options.date?.() ? { date: options.date() } : {}),
                ...(cursor ? { cursor } : {}),
                ...(refresh === true ? { refresh: true } : {}),
            }),
        (work) => work.illustId,
    )
    const needLogin = ref(false)
    /** 是否已经开始过读取：未进入过在线象限时不响应刷新信号。 */
    const started = ref(false)

    /**
     * 读取当前页签的第一页。
     *
     * @returns 无
     */
    async function load(force = false): Promise<void> {
        options.onReload?.()
        needLogin.value = false
        await list.reload({ refresh: force })
        if (list.error.value !== null && isLoginError(list.errorCause.value)) {
            needLogin.value = true
        }
    }

    /**
     * 读取第一页；宿主已知未登录时直接给引导。
     *
     * @returns 无
     */
    async function start(): Promise<void> {
        started.value = true
        if (!options.configured()) {
            needLogin.value = true
            return
        }
        await load()
    }

    /**
     * 手动刷新：清掉上游每日缓存后重新读取当前页签的第一页。
     *
     * @returns 无
     */
    async function refresh(): Promise<void> {
        started.value = true
        if (!options.configured()) {
            needLogin.value = true
            return
        }
        await load(true)
    }

    /**
     * 打开登录入口前复查一次登录态。
     *
     * @returns 已登录并已重新开始读取时为 true
     */
    async function retryLogin(): Promise<boolean> {
        try {
            const status = await getPixivStatus()
            if (status.configured && status.loggedIn) {
                void start()
                return true
            }
        } catch {
            // 读不到状态就按「仍需登录」处理，直接给引导。
        }
        return false
    }

    /**
     * 批量写入收藏并同步卡片。
     *
     * @param illustIds 作品号列表
     * @param bookmarked 目标收藏状态
     * @returns 写入结果
     */
    async function bookmark(
        illustIds: string[],
        bookmarked: boolean,
    ): Promise<PixivBookmarksResult> {
        const result = await setPixivBookmarks(illustIds, bookmarked)
        const done = new Set(result.bookmarked)
        list.items.value = list.items.value.map((work) =>
            done.has(work.illustId) ? { ...work, bookmarked } : work,
        )
        return result
    }

    watch(
        options.kind,
        () => {
            list.reset()
            options.onReset?.()
            void start()
        },
        { flush: 'sync' },
    )

    // 排行榜模式或日期变化：与换页签同一套复位，避免旧页的游标继续往下翻。
    watch(
        () => [options.mode?.() ?? 'day', options.date?.() ?? ''] as const,
        () => {
            if (options.kind() !== 'ranking') {
                return
            }
            list.reset()
            options.onReset?.()
            void start()
        },
        { flush: 'sync' },
    )

    watch(
        () => options.revision(),
        () => {
            if (started.value && options.active()) {
                options.onReset?.()
                void start()
            }
        },
    )

    watch(
        () => options.active(),
        (active) => {
            if (active && !started.value) {
                void start()
            }
        },
    )

    watch(
        () => options.configured(),
        (configured) => {
            // 登录成功后如果停在推荐流，自动重试一次；退出登录则回到引导。
            if (!started.value || !options.active()) {
                return
            }
            if (configured && needLogin.value) {
                void start()
            } else if (!configured) {
                needLogin.value = true
            }
        },
    )

    onMounted(() => {
        if (options.active()) {
            void start()
        }
    })

    return { ...list, needLogin, start, refresh, retryLogin, bookmark }
}

/**
 * 搜索视图参数。
 */
export interface PixivSearchDataOptions {
    /** 数据来源：本地作品库或上游搜索 */
    source: () => 'local' | 'online'
    /** 已提交的关键词 */
    word: () => string
    /** 宿主已知的登录态 */
    configured: () => boolean
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: () => number
    /** 在线搜索排序 */
    sort: () => PixivSearchSort
    /** 在线搜索对象 */
    target: () => PixivSearchTarget
    /** 查询条件变化前的复位（清空选择等） */
    onReset?: () => void
    /** 每次读取第一页时调用 */
    onReload?: () => void
}

/**
 * 搜索视图数据。
 */
export interface PixivSearchData {
    /** 当前是否为在线搜索 */
    online: ComputedRef<boolean>
    /** 是否需要登录引导 */
    needLogin: ComputedRef<boolean>
    /** 当前来源的数据 */
    items: ComputedRef<(PixivOnlineWork | PixivWorkSummary)[]>
    /** 当前来源的总数 */
    total: ComputedRef<number>
    /** 首屏加载中 */
    loading: ComputedRef<boolean>
    /** 追加页加载中 */
    loadingMore: ComputedRef<boolean>
    /** 失败文案 */
    error: ComputedRef<string | null>
    /** 下一页游标 */
    nextCursor: ComputedRef<string | null>
    /** 读取当前来源的第一页 */
    reload: () => Promise<void>
    /** 追加下一页 */
    loadMore: () => Promise<void>
}

/**
 * 搜索视图：本地与在线两套分页并存，跟随来源切换。
 *
 * @param options 来源、关键词、登录态与回调
 * @returns 当前来源的列表数据
 */
export function usePixivSearchData(options: PixivSearchDataOptions): PixivSearchData {
    const onlineList = usePixivListData<PixivOnlineWork>(
        'pixiv.search.online.firstPage',
        (cursor) =>
            searchPixivWorks({
                word: options.word(),
                sort: options.sort(),
                target: options.target(),
                limit: 30,
                ...(cursor ? { cursor } : {}),
            }),
        (work) => work.illustId,
    )
    const localList = usePixivListData<PixivWorkSummary>(
        'pixiv.search.local.firstPage',
        (cursor) =>
            listPixivWorks({
                search: options.word(),
                limit: 30,
                ...(cursor ? { cursor } : {}),
            }),
        (work) => work.illustId,
    )

    const online = computed<boolean>(() => options.source() === 'online')
    const needLogin = computed<boolean>(() => online.value && !options.configured())
    const current = (): PixivListData<PixivOnlineWork> | PixivListData<PixivWorkSummary> =>
        online.value ? onlineList : localList

    const items = computed<(PixivOnlineWork | PixivWorkSummary)[]>(() =>
        online.value ? onlineList.items.value : localList.items.value,
    )
    const total = computed<number>(() =>
        online.value ? onlineList.items.value.length : localList.total.value,
    )
    const loading = computed<boolean>(() =>
        online.value ? onlineList.loading.value : localList.loading.value,
    )
    const loadingMore = computed<boolean>(() =>
        online.value ? onlineList.loadingMore.value : localList.loadingMore.value,
    )
    const error = computed<string | null>(() =>
        online.value ? onlineList.error.value : localList.error.value,
    )
    const nextCursor = computed<string | null>(() =>
        online.value ? onlineList.nextCursor.value : localList.nextCursor.value,
    )

    /**
     * 读取当前来源的第一页。
     *
     * @returns 无
     */
    async function reload(): Promise<void> {
        options.onReload?.()
        if (needLogin.value) {
            return
        }
        await current().reload()
    }

    /**
     * 追加下一页。
     *
     * @returns 无
     */
    async function loadMore(): Promise<void> {
        if (needLogin.value) {
            return
        }
        await current().loadMore()
    }

    /**
     * 换关键词、换来源或换排序：先清空两侧分页，再读第一页。
     *
     * @returns 无
     */
    function restart(): void {
        onlineList.reset()
        localList.reset()
        options.onReset?.()
        void reload()
    }

    watch([options.word, options.source, options.revision], () => restart(), { flush: 'sync' })
    watch(options.sort, () => restart(), { flush: 'sync' })
    watch(options.target, () => restart(), { flush: 'sync' })
    watch(
        () => options.configured(),
        (configured) => {
            // 登录后停在搜索视图时自动补一次请求；退出登录则回到引导。
            if (configured) {
                restart()
            }
        },
    )

    onMounted(() => {
        void reload()
    })

    return {
        online,
        needLogin,
        items,
        total,
        loading,
        loadingMore,
        error,
        nextCursor,
        reload,
        loadMore,
    }
}

/**
 * 作者资料参数。
 */
export interface PixivAuthorProfileOptions {
    /** 作者键：数字作者 ID 或 `name:<昵称>` */
    userId: () => string
    /** 资料补全信号，递增即强制重抓一次 */
    profileRevision: () => number
}

/**
 * 作者资料与关注动作。
 */
export interface PixivAuthorProfileData {
    /** 作者详情 */
    detail: Ref<PixivAuthorDetail | null>
    /** 资料加载中 */
    loading: Ref<boolean>
    /** 资料失败文案 */
    error: Ref<string | null>
    /** 资料补全中 */
    profileBusy: Ref<boolean>
    /** 读取作者资料 */
    load: () => Promise<void>
    /**
     * 补全作者资料。
     *
     * @returns 成功时为 true
     */
    completeProfile: () => Promise<boolean>
    /**
     * 切换关注状态。
     *
     * @param following 目标关注状态
     * @returns 无
     */
    toggleFollow: (following: boolean) => Promise<void>
}

/**
 * 作者页资料。
 *
 * @param options 作者键与补全信号
 * @returns 资料状态与动作
 */
export function usePixivAuthorProfile(options: PixivAuthorProfileOptions): PixivAuthorProfileData {
    const detail = ref<PixivAuthorDetail | null>(null)
    const loading = ref(false)
    const error = ref<string | null>(null)
    const profileBusy = ref(false)
    /** 资料请求令牌：快速切换 userId 时旧响应不能覆盖新资料。 */
    let loadToken = 0

    /**
     * 读取作者资料。
     *
     * @returns 无
     */
    async function load(): Promise<void> {
        const token = ++loadToken
        const requested = options.userId()
        loading.value = true
        error.value = null
        try {
            const loaded = await getPixivAuthor(requested)
            if (token === loadToken && options.userId() === requested) {
                detail.value = loaded
            }
        } catch (caught) {
            if (token === loadToken && options.userId() === requested) {
                error.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (token === loadToken) {
                loading.value = false
            }
        }
    }

    /**
     * 补全作者资料。
     *
     * @returns 成功时为 true
     */
    async function completeProfile(): Promise<boolean> {
        if (profileBusy.value) {
            return false
        }
        profileBusy.value = true
        try {
            detail.value = await refreshPixivAuthorProfile(options.userId(), true)
            return true
        } catch (caught) {
            error.value = describeIpcError(caught, t('common.error'))
            return false
        } finally {
            profileBusy.value = false
        }
    }

    /**
     * 切换关注状态。
     *
     * @param following 目标关注状态
     * @returns 无
     */
    async function toggleFollow(following: boolean): Promise<void> {
        if (!detail.value) {
            return
        }
        const result = await setPixivFollowing(options.userId(), following)
        detail.value = { ...detail.value, following: result.following }
    }

    watch(options.userId, () => void load(), { immediate: true })
    watch(options.profileRevision, () => void completeProfile())

    return { detail, loading, error, profileBusy, load, completeProfile, toggleFollow }
}

/**
 * 标签资料参数。
 */
export interface PixivTagProfileOptions {
    /** 标签原文 */
    tag: () => string
    /** 资料补全信号，递增即强制重抓一次 */
    profileRevision: () => number
}

/**
 * 标签资料、标签详情图标与补全动作。
 */
export interface PixivTagProfileData {
    /** 标签详情（含标签详情图标与译名） */
    detail: Ref<PixivTagDetail | null>
    /** 资料加载中 */
    loading: Ref<boolean>
    /** 资料失败文案 */
    error: Ref<string | null>
    /** 资料补全中 */
    profileBusy: Ref<boolean>
    /** 标签图标已落盘后的本地签名地址 */
    coverLocalUrl: ComputedRef<string | null>
    /** 标签详情图标原始地址（pximg），渲染层经代理展示 */
    coverRemoteUrl: ComputedRef<string | null>
    /** 读取标签资料 */
    load: () => Promise<void>
    /**
     * 补全标签资料与图标。
     *
     * @returns 成功时为 true
     */
    completeProfile: () => Promise<boolean>
}

/**
 * 标签页资料。
 *
 * 标签图标只来自标签详情接口返回的 pixpedia 图标，不再用最新本地作品或
 * 在线搜索首图顶替；已落盘图标由详情里的本地签名地址离线展示。
 *
 * @param options 标签原文与补全信号
 * @returns 资料状态与动作
 */
export function usePixivTagProfile(options: PixivTagProfileOptions): PixivTagProfileData {
    const detail = ref<PixivTagDetail | null>(null)
    const loading = ref(false)
    const error = ref<string | null>(null)
    const profileBusy = ref(false)
    /** 标签图标本地签名地址：来自标签详情自带字段。 */
    const coverLocalUrl = computed<string | null>(() => detail.value?.coverLocalUrl ?? null)
    /** 标签图标上游地址：来自标签详情自带字段。 */
    const coverRemoteUrl = computed<string | null>(() => detail.value?.coverRemoteUrl ?? null)

    /**
     * 读取标签资料。
     *
     * @returns 无
     */
    async function load(): Promise<void> {
        const requested = options.tag()
        loading.value = true
        error.value = null
        try {
            const loaded = await getPixivTag(requested)
            if (options.tag() === requested) {
                detail.value = loaded
            }
        } catch (caught) {
            if (options.tag() === requested) {
                error.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (options.tag() === requested) {
                loading.value = false
            }
        }
    }

    /**
     * 补全标签资料。
     *
     * @returns 成功时为 true
     */
    async function completeProfile(): Promise<boolean> {
        if (profileBusy.value) {
            return false
        }
        const requested = options.tag()
        profileBusy.value = true
        try {
            const refreshed = await refreshPixivTagProfile(requested, true)
            if (options.tag() === requested) {
                detail.value = refreshed
            }
            return true
        } catch (caught) {
            if (options.tag() === requested) {
                error.value = describeIpcError(caught, t('common.error'))
            }
            return false
        } finally {
            if (options.tag() === requested) {
                profileBusy.value = false
            }
        }
    }

    watch(
        options.tag,
        () => {
            detail.value = null
            error.value = null
            void load()
        },
        { immediate: true },
    )
    watch(options.profileRevision, () => void completeProfile())

    return {
        detail,
        loading,
        error,
        profileBusy,
        coverLocalUrl,
        coverRemoteUrl,
        load,
        completeProfile,
    }
}
