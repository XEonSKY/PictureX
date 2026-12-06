import { AppError } from '@picturex/contracts'
import type {
    PixivFeedKind,
    PixivOnlineWork,
    PixivOnlineWorkPage,
    PixivSearchSort,
} from '@picturex/contracts'
import type { AppDatabase } from '@picturex/core/db'
import { assertOnlineAuthorKey } from './author-key'
import { cachedPixivOnline } from './online-cache'
import type { PixivClient, PixivIllustDetail, PixivIllustListPage } from './client'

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
     * @returns 插画列表分页
     */
    illustRanking(offset?: number, limit?: number, mode?: 'day'): Promise<PixivIllustListPage>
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
        /** 排序：由新到旧 / 按人气 */
        readonly order?: 'date_desc' | 'popular_desc'
    }): Promise<PixivIllustListPage>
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
     * 流来源：推荐（需登录）、排行榜、最新。
     *
     * 排行榜与最新在部分接口实现里可能缺少排榜方法，因此对应方法按可选处理。
     */
    readonly kind: PixivFeedKind
}

/** 标签在线作品查询参数。 */
export interface ListTagWorksOnlineOptions extends PixivOnlineQuery {
    /** Pixiv 客户端 */
    readonly client: PixivOnlineClient
    /** 标签原文 */
    readonly tag: string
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
    const placeholders = illustIds.map(() => '?').join(', ')
    const rows = database
        .prepare(`SELECT id FROM pixiv_illusts WHERE id IN (${placeholders})`)
        .all(...illustIds) as unknown as { id: string }[]
    return new Set(rows.map((row) => row.id))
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
    allowR18 = false,
): PixivOnlineWorkPage {
    const visible =
        allowR18 === true
            ? page.illusts
            : page.illusts.filter((illust) => (illust.xRestrict ?? 0) === 0)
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
    readonly cursor?: string | null
    readonly limit?: number
    /** 是否保留 R-18 / R-18G 作品，默认 false */
    readonly allowR18?: boolean
}): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor ?? undefined)
    const limit = options.limit ?? 30
    const page = await options.client.bookmarks(offset, limit, options.restrict)
    return toOnlinePage(
        options.database,
        {
            illusts: page.illusts,
            nextOffset: page.nextOffset,
        },
        options.allowR18,
    )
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
    return cachedPixivOnline(
        `author:${options.userId}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}`,
        async () => {
            const page = await options.client.userIllusts(options.userId, offset, options.limit)
            return toOnlinePage(options.database, page, options.allowR18)
        },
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
    return cachedPixivOnline(
        `tag:${options.tag}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}`,
        async () => {
            const page = await options.client.searchIllust({
                word: options.tag,
                offset,
                limit: options.limit,
            })
            return toOnlinePage(options.database, page, options.allowR18)
        },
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
    },
): Promise<PixivOnlineWorkPage> {
    const offset = parseOffset(options.cursor)
    // 相关度就是上游不带 sort 时的默认顺序；由新到旧与按人气各自显式指定。
    const order =
        options.sort === 'popular'
            ? ('popular_desc' as const)
            : options.sort === 'new'
              ? ('date_desc' as const)
              : undefined
    return cachedPixivOnline(
        `search:${options.word}:${options.sort}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}`,
        async () => {
            const page = await options.client.searchIllust({
                word: options.word,
                offset,
                limit: options.limit,
                ...(order === undefined ? {} : { order }),
            })
            return toOnlinePage(options.database, page, options.allowR18)
        },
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
    return cachedPixivOnline(
        `feed:${options.kind}:${String(offset)}:${String(options.limit ?? 30)}:${options.allowR18 === true ? 'r18' : 'safe'}`,
        async () => {
            let page: PixivIllustListPage
            if (options.kind === 'ranking') {
                page = await options.client.illustRanking(offset, options.limit, 'day')
            } else if (options.kind === 'new') {
                page = await options.client.illustNew(offset, options.limit)
            } else if (options.kind === 'follow') {
                page = await options.client.illustFollow(offset, options.limit)
            } else {
                page = await options.client.illustRecommended(offset, options.limit)
            }
            return toOnlinePage(options.database, page, options.allowR18)
        },
    )
}
