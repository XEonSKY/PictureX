import { AppError } from '../../../renderer/contracts'
import type {
    PixivBookmarkTag,
    PixivCommentPage as PixivCommentPageDto,
    PixivFeedKind,
    PixivOnlineWork,
    PixivOnlineWorkPage,
    PixivRankingMode,
    PixivSearchSort,
    PixivSearchTarget,
    PixivSpotlightPage as PixivSpotlightPageDto,
    PixivUserPage,
} from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { assertOnlineAuthorKey } from './author-key'
import { fixedInPlaceholders, paddedIdChunks } from './sql-chunk'
import { cachedPixivOnline, type PixivOnlineCacheOptions } from './online-cache'
import type {
    PixivClient,
    PixivCommentPage,
    PixivIllustDetail,
    PixivIllustListPage,
    PixivSpotlightPage,
    PixivUserListPage,
} from './client'

/** 在线作品列表所需的客户端能力。 */
export interface PixivOnlineClient {
    /**
     * 分页读取作者作品。
     *
     * @param userId 作者 ID
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 插画列表分页
     */
    userIllusts(userId: string, offset?: number, limit?: number): Promise<PixivIllustListPage>
    /**
     * 读取在线推荐插画。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 插画列表分页
     */
    illustRecommended(offset?: number, limit?: number): Promise<PixivIllustListPage>
    /**
     * 读取关注作者的新作。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 插画列表分页
     */
    illustFollow(offset?: number, limit?: number): Promise<PixivIllustListPage>
    /**
     * 读取插画排行榜。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @param mode 榜单类型
     * @param date 榜单日期（YYYY-MM-DD）；省略表示当日
     * @returns 插画列表分页
     */
    illustRanking(
        offset?: number,
        limit?: number,
        mode?: PixivRankingMode,
        date?: string,
    ): Promise<PixivIllustListPage>
    /**
     * 读取最新插画。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 插画列表分页
     */
    illustNew(offset?: number, limit?: number): Promise<PixivIllustListPage>
    /**
     * 按标签搜索插画。
     *
     * @param options 搜索参数
     * @returns 插画列表分页
     */
    searchIllust(options: {
        /** 搜索词 */
        readonly word: string
        /** 起始偏移 */
        readonly offset?: number
        /** 单页数量 */
        readonly limit?: number
        /** 排序：时间与三种人气排序 */
        readonly order?:
            'date_desc' | 'date_asc' | 'popular_desc' | 'popular_male_desc' | 'popular_female_desc'
        /** 搜索对象 */
        readonly searchTarget?:
            'partial_match_for_tags' | 'exact_match_for_tags' | 'title_and_caption'
    }): Promise<PixivIllustListPage>
}

/** 搜索联想与热门标签所需的客户端能力。 */
export interface PixivDiscoveryClient {
    /**
     * 读取输入联想词。
     *
     * @param word 输入中的关键词
     * @returns 候选词列表
     */
    searchAutocomplete(word: string): Promise<string[]>
    /**
     * 读取插画热门标签。
     *
     * @returns 标签原文与译名
     */
    trendingTags(): Promise<readonly { tag: string; translatedName: string }[]>
}

/** 在线作品查询的公共参数。 */
export interface PixivOnlineQuery {
    /** 应用数据库，用于一次批量查询哪些作品已在资料库里 */
    readonly database: AppDatabase
    /** 每批条数 */
    readonly limit: number
    /** 上游 offset 游标（十进制字符串）；省略表示第一页 */
    readonly cursor?: string
    /**
     * 是否允许 R-18 / R-18G 作品；默认 false。
     *
     * 过滤在映射层按 xRestrict 完成：关闭时只保留全年龄作品，分页游标仍按上游偏移推进。
     */
    readonly allowR18?: boolean
    /** 屏蔽标签（大小写不敏感）；命中任一标签的作品不显示 */
    readonly hiddenTags?: readonly string[]
    /** 屏蔽作者 ID */
    readonly hiddenAuthors?: readonly string[]
    /** 是否隐藏 AI 生成作品 */
    readonly hideAi?: boolean
    /** 手动刷新：跳过缓存强制回源 */
    readonly refresh?: boolean
}

/** 作者在线作品查询参数。 */
export interface ListAuthorWorksOnlineOptions extends PixivOnlineQuery {
    /** Pixiv 客户端 */
    readonly client: PixivOnlineClient
    /** 作者 ID */
    readonly userId: string
}

/** 在线推荐流查询参数。 */
export interface ListFeedOnlineOptions extends PixivOnlineQuery {
    /** Pixiv 客户端 */
    readonly client: PixivOnlineClient
    /**
     * 流来源：推荐（需登录）、关注、排行榜、最新。
     *
     * 排行榜与最新在部分接口实现里可能缺少排榜方法，因此对应方法按可选处理。
     */
    readonly kind: PixivFeedKind
    /** 排行榜模式，仅 kind=ranking 时生效 */
    readonly mode?: PixivRankingMode
    /** 排行榜日期（YYYY-MM-DD），仅 kind=ranking 时生效 */
    readonly date?: string
}

/** 标签在线作品查询参数。 */
export interface ListTagWorksOnlineOptions extends PixivOnlineQuery {
    /** Pixiv 客户端 */
    readonly client: PixivOnlineClient
    /** 标签原文 */
    readonly tag: string
}

/** 相关作品查询参数。 */
export interface ListRelatedWorksOnlineOptions extends PixivOnlineQuery {
    /** Pixiv 客户端 */
    readonly client: PixivClient
    /** 作为参考的作品 ID */
    readonly illustId: string
}

/**
 * 解析上游 offset 游标。
 *
 * @param cursor 游标文本
 * @returns 起始偏移；未提供时为 0
 * @throws {AppError} 游标不是非负整数时抛出 BAD_REQUEST
 */
function parseOffset(cursor: string | undefined): number {
    if (cursor === undefined || cursor.length === 0) {
        return 0
    }
    const offset = Number(cursor)
    if (!Number.isInteger(offset) || offset < 0) {
        throw new AppError('BAD_REQUEST', '在线作品游标格式不正确')
    }
    return offset
}

/**
 * 一次批量查出这批作品里哪些已在本地资料库（资料库只收录收藏）。
 *
 * 单条 SELECT 完成，避免逐作品查库。
 *
 * @param database 应用数据库
 * @param illustIds 作品 ID 列表
 * @returns 已入库的作品 ID 集合
 */
function readBookmarked(database: AppDatabase, illustIds: readonly string[]): Set<string> {
    if (illustIds.length === 0) {
        return new Set()
    }
    // 固定块大小的 IN：同一 SQL 文本可复用预编译语句，也不受单页条数变化影响。
    const statement = database.prepare(
        `SELECT id FROM pixiv_illusts WHERE id IN (${fixedInPlaceholders()})`,
    )
    const found = new Set<string>()
    for (const chunk of paddedIdChunks(illustIds)) {
        for (const row of statement.all(...chunk) as unknown as { id: string }[]) {
            found.add(row.id)
        }
    }
    return found
}

/**
 * 用本地资料库的当前状态刷新「已收藏」标记。
 *
 * 收藏标记不属于上游列表内容：缓存只保存上游结果，资料库同步或收藏变化后
 * 重新叠加一次即可，不必让整份在线缓存失效后重拉上游。
 *
 * @param database 应用数据库
 * @param page 在线作品分页（可能来自缓存）
 * @returns 带最新收藏标记的分页
 */
function refreshBookmarked(database: AppDatabase, page: PixivOnlineWorkPage): PixivOnlineWorkPage {
    const bookmarked = readBookmarked(
        database,
        page.items.map((item) => item.illustId),
    )
    return {
        items: page.items.map((item) => {
            const next = bookmarked.has(item.illustId)
            return next === item.bookmarked ? item : { ...item, bookmarked: next }
        }),
        nextCursor: page.nextCursor,
    }
}

/**
 * 读取带缓存的在线作品分页，并在返回前叠加最新的收藏标记。
 *
 * @param database 应用数据库
 * @param key 缓存键
 * @param loader 未命中时的加载函数
 * @param options 缓存有效期与失败回退选项
 * @returns 带最新收藏标记的在线作品分页
 */
async function cachedOnlinePage(
    database: AppDatabase,
    key: string,
    loader: () => Promise<PixivOnlineWorkPage>,
    options: PixivOnlineCacheOptions = {},
): Promise<PixivOnlineWorkPage> {
    return refreshBookmarked(database, await cachedPixivOnline(key, loader, options))
}

/**
 * 把上游插画映射为在线作品项。
 *
 * @param illust 上游插画详情
 * @param bookmarked 本地资料库已有作品 ID 集合
 * @returns 在线作品项
 */
function toOnlineWork(illust: PixivIllustDetail, bookmarked: Set<string>): PixivOnlineWork {
    return {
        illustId: illust.id,
        title: illust.title,
        userName: illust.userName,
        userId: illust.userId,
        pageCount: illust.pageCount,
        thumbUrl: illust.thumbUrl,
        tags: [...illust.tags],
        translatedTags: [...illust.translatedTags],
        isUgoira: illust.isUgoira,
        width: illust.width ?? null,
        height: illust.height ?? null,
        xRestrict: illust.xRestrict ?? 0,
        bookmarked: bookmarked.has(illust.id),
    }
}

/**
 * 把上游分页映射为在线作品分页。
 *
 * 分级过滤在映射层完成：allowR18 为 false 时只保留 xRestrict = 0 的作品。
 * 过滤后当前页可能少于 limit，但游标仍按上游偏移推进，不会丢页。
 *
 * @param database 应用数据库
 * @param page 上游插画列表分页
 * @param allowR18 是否保留 R-18 / R-18G 作品，默认 false
 * @returns 在线作品分页
 */
function toOnlinePage(
    database: AppDatabase,
    page: PixivIllustListPage,
    options: Pick<PixivOnlineQuery, 'allowR18' | 'hiddenTags' | 'hiddenAuthors' | 'hideAi'> = {},
): PixivOnlineWorkPage {
    const hiddenTags = new Set((options.hiddenTags ?? []).map((tag) => tag.toLowerCase()))
    const hiddenAuthors = new Set(options.hiddenAuthors ?? [])
    const visible = page.illusts.filter((illust) => {
        if (options.allowR18 !== true && (illust.xRestrict ?? 0) !== 0) {
            return false
        }
        if (options.hideAi === true && illust.aiType === 2) {
            return false
        }
        if (illust.userId !== null && hiddenAuthors.has(illust.userId)) {
            return false
        }
        if (hiddenTags.size > 0 && illust.tags.some((tag) => hiddenTags.has(tag.toLowerCase()))) {
            return false
        }
        return true
    })
    const bookmarked = readBookmarked(
        database,
        visible.map((illust) => illust.id),
    )
    return {
        items: visible.map((illust) => toOnlineWork(illust, bookmarked)),
        nextCursor: page.nextOffset === null ? null : String(page.nextOffset),
    }
}

/**
 * 读取当前账号的收藏列表（公开或非公开）。
 *
 * @param options 查询参数
 * @returns 在线作品分页
 */
export async function listMyBookmarksOnline(options: {
    readonly client: PixivClient
    readonly database: AppDatabase
    readonly restrict: 'public' | 'private'
    /** 收藏标签筛选；省略表示全部 */
    readonly tag?: string
    readonly cursor?: string | null
    readonly limit?: number
    /** 是否保留 R-18 / R-18G 作品，默认 false */
    readonly allowR18?: boolean
    /** 屏蔽的标签（小写比对） */
    readonly hiddenTags?: readonly string[]
    /** 屏蔽的作者 ID */
    readonly hiddenAuthors?: readonly string[]
    /** 是否隐藏 AI 生成作品 */
    readonly hideAi?: boolean
}): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor ?? undefined)
    const limit = options.limit ?? 30
    const page = await options.client.bookmarks(offset, limit, options.restrict, options.tag)
    return toOnlinePage(
        options.database,
        {
            illusts: page.illusts,
            nextOffset: page.nextOffset,
        },
        options,
    )
}

/**
 * 把在线屏蔽条件压成缓存键后缀。
 *
 * 在线结果在过滤后整体入缓存；键若不含屏蔽条件，改屏蔽词/AI 开关后仍会命中旧结果（PIX-13）。
 *
 * @param options 含屏蔽条件的查询参数
 * @returns 稳定的屏蔽条件串
 */
function shieldKey(options: {
    readonly hiddenTags?: readonly string[]
    readonly hiddenAuthors?: readonly string[]
    readonly hideAi?: boolean
}): string {
    const tags = [...(options.hiddenTags ?? [])]
        .map((tag) => tag.toLowerCase())
        .sort()
        .join(',')
    const authors = [...(options.hiddenAuthors ?? [])].sort().join(',')
    return `h${options.hideAi === true ? '1' : '0'}-t${tags}-a${authors}`
}

/**
 * 读取某位作者的在线作品列表（直接读上游，不落库）。
 *
 * @param options 查询参数
 * @returns 在线作品分页
 * @throws {AppError} 作者键不是数字作者 ID 时抛出 BAD_REQUEST（不发上游请求）；
 * 游标非法或上游请求失败时抛出
 */
export async function listAuthorWorksOnline(
    options: ListAuthorWorksOnlineOptions,
): Promise<PixivOnlineWorkPage> {
    assertOnlineAuthorKey(options.userId)
    const offset = parseOffset(options.cursor)
    return cachedOnlinePage(
        options.database,
        `author:${options.userId}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}:${shieldKey(options)}`,
        async () => {
            const page = await options.client.userIllusts(options.userId, offset, options.limit)
            return toOnlinePage(options.database, page, options)
        },
        { staleIfError: true },
    )
}

/**
 * 按标签搜索上游最新作品（直接读上游，不落库）。
 *
 * @param options 查询参数
 * @returns 在线作品分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function listTagWorksOnline(
    options: ListTagWorksOnlineOptions,
): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor)
    return cachedOnlinePage(
        options.database,
        `tag:${options.tag}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}:${shieldKey(options)}`,
        async () => {
            const page = await options.client.searchIllust({
                word: options.tag,
                offset,
                limit: options.limit,
            })
            return toOnlinePage(options.database, page, options)
        },
        { staleIfError: true },
    )
}

/**
 * 读取与指定作品相关的插画（直接读上游，不落库）。
 *
 * 相关作品由上游按标签、系列与收藏行为推荐；结果与其它在线列表同构，
 * 因此同样带上「本地资料库已有」标记并按分级设置过滤。
 *
 * @param options 查询参数
 * @returns 在线作品分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function listRelatedWorksOnline(
    options: ListRelatedWorksOnlineOptions,
): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor)
    return cachedOnlinePage(
        options.database,
        `related:${options.illustId}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}:${shieldKey(options)}`,
        async () => {
            const page = await options.client.relatedIllusts(
                options.illustId,
                offset,
                options.limit,
            )
            return toOnlinePage(options.database, page, options)
        },
        { daily: true, staleIfError: true, refresh: options.refresh === true },
    )
}

/**
 * 按关键词搜索上游作品（直接读上游，不落库）。
 *
 * 排序语义与 Pixiv 站点一致：`new` 由新到旧（默认）、`popular` 按人气、`related` 按相关度。
 *
 * @param options 查询参数（含搜索词与排序）
 * @returns 在线作品分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function searchWorksOnline(
    options: PixivOnlineQuery & {
        /** Pixiv 客户端 */
        readonly client: PixivOnlineClient
        /** 搜索词 */
        readonly word: string
        /** 排序方式 */
        readonly sort: PixivSearchSort
        /** 搜索对象，默认部分匹配标签 */
        readonly target?: PixivSearchTarget
    },
): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor)
    const target = options.target ?? 'tags'
    // 相关度就是上游不带 sort 时的默认顺序；其余排序各自显式指定上游取值。
    const order =
        options.sort === 'related'
            ? undefined
            : options.sort === 'old'
              ? ('date_asc' as const)
              : options.sort === 'popular'
                ? ('popular_desc' as const)
                : options.sort === 'popular_male'
                  ? ('popular_male_desc' as const)
                  : options.sort === 'popular_female'
                    ? ('popular_female_desc' as const)
                    : ('date_desc' as const)
    const searchTarget =
        target === 'exact_tags'
            ? ('exact_match_for_tags' as const)
            : target === 'title_and_caption'
              ? ('title_and_caption' as const)
              : ('partial_match_for_tags' as const)
    return cachedOnlinePage(
        options.database,
        `search:${options.word}:${options.sort}:${target}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}:${shieldKey(options)}`,
        async () => {
            const page = await options.client.searchIllust({
                word: options.word,
                offset,
                limit: options.limit,
                searchTarget,
                ...(order === undefined ? {} : { order }),
            })
            return toOnlinePage(options.database, page, options)
        },
        { staleIfError: true },
    )
}

/**
 * 读取输入联想词（直接读上游，短时缓存）。
 *
 * @param options 客户端与关键词
 * @returns 候选词列表
 * @throws {AppError} 上游请求失败时抛出
 */
export async function searchSuggestionsOnline(options: {
    readonly client: PixivDiscoveryClient
    readonly word: string
}): Promise<string[]> {
    return cachedPixivOnline(`suggest:${options.word}`, () =>
        options.client.searchAutocomplete(options.word),
    )
}

/** 热门标签缓存有效期：对齐 PIXEZ getIllustTrendTags 的 1 小时新鲜窗口。 */
const TRENDING_TAGS_TTL_MS = 60 * 60 * 1000

/**
 * 读取插画热门标签（直接读上游，1 小时新鲜缓存，失败回退旧值）。
 *
 * @param options 客户端
 * @returns 标签原文与译名
 * @throws {AppError} 上游请求失败时抛出
 */
export async function listTrendingTagsOnline(options: {
    readonly client: PixivDiscoveryClient
    readonly refresh?: boolean
}): Promise<{ tag: string; translatedName: string }[]> {
    return cachedPixivOnline(
        'trending:illust',
        async () => {
            const items = await options.client.trendingTags()
            return items.map((item) => ({ tag: item.tag, translatedName: item.translatedName }))
        },
        { ttlMs: TRENDING_TAGS_TTL_MS, staleIfError: true, refresh: options.refresh === true },
    )
}

/**
 * 读取在线推荐流（推荐 / 排行榜 / 最新，直接读上游，不落库）。
 *
 * 三个来源的翻页都由上游 `next_url` 是否存在决定：排行榜与最新通常不返回 `next_url`，
 * 此时 `nextCursor` 为 null（不翻页），游标一律使用上游 offset 的十进制字符串。
 *
 * @param options 查询参数
 * @returns 在线作品分页
 * @throws {AppError} 游标非法、客户端缺少对应榜单方法或上游请求失败时抛出
 */
export async function listFeedOnline(options: ListFeedOnlineOptions): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor)
    const mode = options.mode ?? 'day'
    const date = options.date ?? ''
    return cachedOnlinePage(
        options.database,
        `feed:${options.kind}:${mode}:${date}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}:${shieldKey(options)}`,
        async () => {
            let page: PixivIllustListPage
            if (options.kind === 'ranking') {
                page = await options.client.illustRanking(
                    offset,
                    options.limit,
                    mode,
                    date.length > 0 ? date : undefined,
                )
            } else if (options.kind === 'new') {
                page = await options.client.illustNew(offset, options.limit)
            } else if (options.kind === 'follow') {
                page = await options.client.illustFollow(offset, options.limit)
            } else {
                page = await options.client.illustRecommended(offset, options.limit)
            }
            return toOnlinePage(options.database, page, options)
        },
        { daily: true, staleIfError: true, refresh: options.refresh === true },
    )
}

/**
 * 把客户端评论分页映射成契约分页。
 *
 * @param page 客户端分页
 * @returns 契约分页
 */
function toCommentPage(page: PixivCommentPage): PixivCommentPageDto {
    return {
        items: page.comments.map((comment) => ({
            id: comment.id,
            content: comment.content,
            userId: comment.userId,
            userName: comment.userName,
            avatarUrl: comment.avatarUrl,
            parentCommentId: comment.parentCommentId,
            created: comment.created,
            hasReplies: comment.hasReplies,
        })),
        nextCursor: page.nextOffset === null ? null : String(page.nextOffset),
    }
}

/**
 * 把客户端用户分页映射成契约分页。
 *
 * @param page 客户端分页
 * @returns 契约分页
 */
function toUserPage(page: PixivUserListPage): PixivUserPage {
    return {
        items: page.users.map((user) => ({
            userId: user.userId,
            userName: user.userName,
            account: user.account,
            avatarUrl: user.avatarUrl,
            following: user.following,
        })),
        nextCursor: page.nextOffset === null ? null : String(page.nextOffset),
    }
}

/**
 * 读取作品评论分页（直接读上游）。
 *
 * @param options 客户端、作品号与分页参数
 * @returns 评论分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function listCommentsOnline(options: {
    readonly client: PixivClient
    readonly illustId: string
    readonly cursor?: string
    readonly limit?: number
}): Promise<PixivCommentPageDto> {
    const offset = parseOffset(options.cursor)
    const page = await options.client.comments(options.illustId, offset, options.limit)
    return toCommentPage(page)
}

/**
 * 读取某条评论的回复分页（直接读上游）。
 *
 * @param options 客户端、父评论号与分页参数
 * @returns 评论分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function listCommentRepliesOnline(options: {
    readonly client: PixivClient
    readonly commentId: string
    readonly cursor?: string
    readonly limit?: number
}): Promise<PixivCommentPageDto> {
    const offset = parseOffset(options.cursor)
    const page = await options.client.commentReplies(options.commentId, offset, options.limit)
    return toCommentPage(page)
}

/**
 * 发表评论或回复。
 *
 * @param options 客户端、作品号、正文与可选的父评论号
 * @returns 新评论 ID 与时间
 * @throws {AppError} 未登录或上游拒绝时抛出
 */
export async function addCommentOnline(options: {
    readonly client: PixivClient
    readonly illustId: string
    readonly comment: string
    readonly parentCommentId?: string
}): Promise<{ id: string; created: string }> {
    return options.client.addComment(options.illustId, options.comment, options.parentCommentId)
}

/**
 * 读取推荐画师。
 *
 * @param options 客户端与分页参数
 * @returns 用户分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function listRecommendedUsersOnline(options: {
    readonly client: PixivClient
    readonly cursor?: string
    readonly limit?: number
    readonly refresh?: boolean
}): Promise<PixivUserPage> {
    const offset = parseOffset(options.cursor)
    return cachedPixivOnline(
        // 旧版缓存可能保存了因响应字段解析错误得到的空结果，升级键前缀直接丢弃。
        `recommended-users-v2:${String(offset)}:${String(options.limit ?? 20)}`,
        async () => toUserPage(await options.client.usersRecommended(offset, options.limit)),
        { daily: true, staleIfError: true, refresh: options.refresh === true },
    )
}

/**
 * 读取相关画师。
 *
 * @param options 客户端、种子画师与分页参数
 * @returns 用户分页
 * @throws {AppError} 种子画师不是数字 ID、游标非法或上游请求失败时抛出
 */
export async function listRelatedUsersOnline(options: {
    readonly client: PixivClient
    readonly userId: string
    readonly cursor?: string
    readonly limit?: number
}): Promise<PixivUserPage> {
    assertOnlineAuthorKey(options.userId)
    const offset = parseOffset(options.cursor)
    return toUserPage(await options.client.userRelated(options.userId, offset, options.limit))
}

/**
 * 搜索画师。
 *
 * @param options 客户端、关键词与分页参数
 * @returns 用户分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function searchUsersOnline(options: {
    readonly client: PixivClient
    readonly word: string
    readonly cursor?: string
    readonly limit?: number
}): Promise<PixivUserPage> {
    const offset = parseOffset(options.cursor)
    return toUserPage(await options.client.searchUser(options.word, offset, options.limit))
}

/**
 * 读取官方特辑分页。
 *
 * 结果按游标缓存到在线缓存库（每日缓存）；上游失败时回退同一键的旧缓存，
 * 首页不会因为一次限流或断网而整块消失。
 *
 * @param options 客户端与分页参数
 * @returns 特辑分页
 * @throws {AppError} 游标非法或上游请求失败时抛出
 */
export async function listSpotlightOnline(options: {
    readonly client: PixivClient
    readonly cursor?: string
    readonly limit?: number
    readonly refresh?: boolean
}): Promise<PixivSpotlightPageDto> {
    const offset = parseOffset(options.cursor)
    const limit = options.limit ?? 30
    return cachedPixivOnline(
        `spotlight:${String(offset)}:${String(limit)}`,
        async () => {
            const page: PixivSpotlightPage = await options.client.spotlight(offset, options.limit)
            return {
                items: page.items.map((item) => ({
                    id: item.id,
                    title: item.title,
                    thumbnail: item.thumbnail,
                    articleUrl: item.articleUrl,
                    publishDate: item.publishDate,
                })),
                nextCursor: page.nextOffset === null ? null : String(page.nextOffset),
            }
        },
        { daily: true, staleIfError: true, refresh: options.refresh === true },
    )
}

/**
 * 读取当前账号的收藏标签。
 *
 * @param options 客户端
 * @returns 标签条目
 * @throws {AppError} 未登录或上游请求失败时抛出
 */
export async function listBookmarkTagsOnline(options: {
    readonly client: PixivClient
}): Promise<{ items: PixivBookmarkTag[] }> {
    const tags = await options.client.bookmarkTags()
    return { items: tags.map((tag) => ({ name: tag.name, count: tag.count })) }
}
