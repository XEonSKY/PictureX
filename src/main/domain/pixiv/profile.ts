import type {
    PixivAuthorDetail,
    PixivFollowResult,
    PixivTagDetail,
} from '../../../renderer/contracts'
import { AppError } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import {
    assertOnlineAuthorKey,
    authorKeyFilter,
    isOnlineAuthorKey,
    localAuthorName,
} from './author-key'
import type { PixivIllustSearchPage, PixivTagDetailInfo, PixivUserDetail } from './client'
import type { PixivImageCache } from './image-cache'
import { fromUnixSeconds, toUnixSeconds } from '../../data/util/time'
import { coreLogger } from '../../data/util/logger'
import { resolveTagIcon, type PixivTagCoverOptions } from './works'

/** 资料新鲜度窗口：24 小时内的抓取结果直接复用，不重复打上游。 */
const PROFILE_FRESH_MS = 24 * 60 * 60 * 1000

/**
 * 已删除/不可见作者的重新探测窗口。
 *
 * 作者被标记为 missing 后在窗口内不再请求上游；窗口过后允许再试一次，
 * 这样一次误判不会让作者永久停在缺失状态。
 */
const AUTHOR_MISSING_RETRY_MS = 7 * 24 * 60 * 60 * 1000

/** 作者资料补全所需的客户端能力。 */
interface PixivProfileClient {
    /**
     * 读取作者资料。
     *
     * @param userId 作者 ID
     * @returns 上游作者资料
     */
    userDetail(userId: string): Promise<PixivUserDetail>
    /**
     * 按标签搜索插画，用于获取标签译名。
     *
     * @param options 搜索参数
     * @returns 搜索分页与标签译名
     */
    searchIllust(options: {
        /** 搜索词 */
        readonly word: string
        /** 起始偏移 */
        readonly offset?: number
        /** 单页数量 */
        readonly limit?: number
    }): Promise<PixivIllustSearchPage>
    /**
     * 读取标签详情（含标签详情图标）。
     *
     * @param word 标签原文
     * @returns 标签详情
     */
    tagDetail(word: string): Promise<PixivTagDetailInfo>
}

/** 关注写入所需的客户端能力。 */
interface PixivFollowClient {
    /**
     * 关注或取消关注作者。
     *
     * @param userId 作者 ID
     * @param following 目标状态
     * @returns 写入后的关注状态
     */
    followUser(userId: string, following: boolean): Promise<{ following: boolean }>
}

/** 作者详情展示选项。 */
export interface PixivAuthorViewOptions {
    /**
     * 为本地资产生成 256 档缩略图签名地址。
     *
     * 省略时封面一律为 null：查询层不持有媒体签名密钥。
     */
    readonly thumbUrl?: (albumId: string, seq: number) => string | null
    /**
     * 把已落盘的作者封面缓存键转成签名地址。
     *
     * 省略时已落盘封面不展示，回退到上游封面地址。
     */
    readonly localUrl?: (cacheKey: string) => string | null
    /**
     * 把已落盘的作者头像缓存键转成签名地址。
     *
     * 省略时头像只保留上游地址，离线模式无法显示已缓存头像。
     */
    readonly avatarUrl?: (cacheKey: string) => string | null
}

/** 作者资料补全选项。 */
export interface RefreshAuthorProfileOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 作者 ID */
    readonly userId: string
    /** 为 true 时忽略本地新鲜度强制重新抓取 */
    readonly refresh?: boolean
    /** Pixiv 客户端 */
    readonly client: PixivProfileClient
    /** 注入时钟，默认当前时间 */
    readonly now?: () => number
    /** 展示选项，用于给封面生成缩略图地址 */
    readonly view?: PixivAuthorViewOptions
    /** 图片缓存；省略时只记录上游封面地址，不落盘 */
    readonly cache?: PixivImageCache
}

/** 标签资料补全选项。 */
export interface RefreshTagProfileOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 标签原文 */
    readonly tag: string
    /** 为 true 时忽略本地新鲜度强制重新抓取 */
    readonly refresh?: boolean
    /** Pixiv 客户端 */
    readonly client: PixivProfileClient
    /** 注入时钟，默认当前时间 */
    readonly now?: () => number
    /** 展示选项，用于把已落盘的标签图标转成签名地址 */
    readonly view?: PixivTagCoverOptions
    /** 图片缓存；省略时只记录推荐图地址，不落盘 */
    readonly cache?: PixivImageCache
}

/** 关注状态写入选项。 */
export interface SetPixivFollowOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 作者 ID */
    readonly userId: string
    /** 目标关注状态 */
    readonly following: boolean
    /** Pixiv 客户端；省略时只改本地记录，便于离线与测试 */
    readonly client?: PixivFollowClient
}

/** 作者资料缓存行。 */
interface AuthorProfileRow {
    /** 作者 ID */
    readonly user_id: string
    /** 作者昵称 */
    readonly user_name: string
    /** 上游账号 */
    readonly account: string
    /** 作者自述 */
    readonly comment: string
    /** 头像地址 */
    readonly avatar_url: string | null
    /** 头像已落盘缓存键 */
    readonly avatar_local_key: string | null
    /** 本地记录是否已关注 */
    readonly following: number
    /** 上游公开作品总数 */
    readonly total_works: number
    /** 补全时间戳 */
    readonly fetched_at: number
    /** 已落盘封面键 */
    readonly cover_local_key: string | null
    /** 上游封面地址 */
    readonly cover_url: string | null
    /** 资料状态：missing 表示上游已删除或不可见 */
    readonly status: string
}

/**
 * 把作品同步拿到的作者封面纳入覆盖范围。
 *
 * 只在补全写库的同一事务里使用：作品同步已把封面地址写进资料表，
 * 若补全时整行覆盖成 `NULL`，作品同步刚拿到的封面会被抹掉，
 * 列表封面随之消失。快照提前读取原值即可保证「没有新值就保留旧值」。
 */
interface AuthorCoverSnapshot {
    /** 原封面地址 */
    readonly coverUrl: string | null
    /** 原已落盘封面键 */
    readonly coverLocalKey: string | null
    /** 原封面抓取时间 */
    readonly coverFetchedAt: number
}

/** 资料行里与封面相关的列。 */
interface AuthorCoverRow {
    /** 已落盘封面键 */
    readonly cover_local_key: string | null
    /** 上游封面地址 */
    readonly cover_url: string | null
    /** 封面抓取时间 */
    readonly cover_fetched_at: number
}

/**
 * 读取作者在本地作品缓存里的聚合统计。
 *
 * 作品数只读作品缓存本表；页数与资产数一次分组扫描算出，
 * 与作者列表同一口径（只统计未进回收站的资产）。作者键既可以是数字作者 ID，
 * 也可以是 `name:<昵称>` 的仅本地键，判定条件与作者聚合共用一份。
 *
 * @param database 应用数据库
 * @param userId 作者键
 * @returns 作品数、已登记页数、资产数与最近昵称
 */
function readAuthorAggregates(
    database: AppDatabase,
    userId: string,
): {
    works: number
    localPages: number
    assetCount: number
    latestName: string
    cover: { albumId: string; seq: number } | null
} {
    const ownFilter = authorKeyFilter('', userId)
    const ownedFilter = authorKeyFilter('owned.', userId)
    const worksRow = database
        .prepare(`SELECT COUNT(*) AS works FROM pixiv_illusts WHERE ${ownFilter.clause}`)
        .get(...ownFilter.params) as { works: number } | undefined
    const linkedRow = database
        .prepare(
            `SELECT COUNT(DISTINCT link.illust_id || ':' || link.page_index) AS local_pages,
                    COUNT(*) AS asset_count
             FROM pixiv_links AS link
             JOIN pixiv_illusts AS owned ON owned.id = link.illust_id
             JOIN assets AS asset
                ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
             WHERE asset.deleted_at IS NULL AND ${ownedFilter.clause}`,
        )
        .get(...ownedFilter.params) as { local_pages: number; asset_count: number } | undefined
    const nameRow = database
        .prepare(
            `SELECT user_name FROM pixiv_illusts
             WHERE ${ownFilter.clause} ORDER BY fetched_at DESC, id DESC LIMIT 1`,
        )
        .get(...ownFilter.params) as { user_name: string | null } | undefined
    const coverRow = database
        .prepare(
            `SELECT link.album_id AS album_id, link.asset_seq AS asset_seq
             FROM pixiv_links AS link
             JOIN pixiv_illusts AS owned ON owned.id = link.illust_id
             JOIN assets AS asset
                ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
             WHERE asset.deleted_at IS NULL AND ${ownedFilter.clause}
             ORDER BY link.album_id ASC, link.asset_seq ASC LIMIT 1`,
        )
        .get(...ownedFilter.params) as { album_id: string; asset_seq: number } | undefined
    return {
        works: worksRow?.works ?? 0,
        localPages: linkedRow?.local_pages ?? 0,
        assetCount: linkedRow?.asset_count ?? 0,
        latestName: nameRow?.user_name ?? '',
        cover: coverRow ? { albumId: coverRow.album_id, seq: coverRow.asset_seq } : null,
    }
}

/**
 * 读取作者详情（资料缓存 + 本地聚合），不联网。
 *
 * 作者键既可以是数字作者 ID，也可以是 `name:<昵称>` 的仅本地键；后者没有
 * 上游资料，只返回本地聚合结果，`online` 为 false 表示在线能力一律关闭。
 *
 * @param database 应用数据库
 * @param userId 作者键
 * @param view 展示选项，用于给封面生成缩略图地址
 * @returns 作者详情；从未同步过的作者也会返回零值而不是抛错
 */
export function readAuthorDetail(
    database: AppDatabase,
    userId: string,
    view: PixivAuthorViewOptions = {},
): PixivAuthorDetail {
    const row = database
        .prepare(
            `SELECT user_id, user_name, account, comment, avatar_url, following,
                total_works, fetched_at, cover_local_key, cover_url, status,
                (SELECT CASE WHEN source = 'profile' THEN cache_key
                             ELSE cache_key || '.' || ext END
                 FROM pixiv_image_cache
                 WHERE partition = 'avatar' AND url = pixiv_authors.avatar_url
                 LIMIT 1) AS avatar_local_key
             FROM pixiv_authors WHERE user_id = ?`,
        )
        .get(userId) as AuthorProfileRow | undefined
    const aggregates = readAuthorAggregates(database, userId)
    const fetchedAt = fromUnixSeconds(row?.fetched_at ?? 0)
    const online = isOnlineAuthorKey(userId)
    return {
        userId,
        online,
        userName:
            (row?.user_name ?? '') ||
            aggregates.latestName ||
            (online ? '' : (localAuthorName(userId) ?? '')),
        account: row?.account ?? '',
        comment: row?.comment ?? '',
        avatarUrl: row?.avatar_url ?? null,
        avatarLocalUrl:
            row?.avatar_local_key !== null && row?.avatar_local_key !== undefined
                ? (view.avatarUrl?.(row.avatar_local_key) ?? null)
                : null,
        following: (row?.following ?? 0) === 1,
        totalWorks: row?.total_works ?? 0,
        fetchedAt,
        works: aggregates.works,
        localPages: aggregates.localPages,
        assetCount: aggregates.assetCount,
        coverThumbUrl: authorDetailCoverUrl(row, aggregates, view),
        coverRemoteUrl: row?.cover_url ?? null,
        complete: fetchedAt > 0,
    }
}

/**
 * 计算作者详情的封面：已落盘封面 → 上游封面 → 作品方形缩略图。
 *
 * 与作者列表同一套三级回退，只是详情多一次本地资产查询的结果可用；
 * 头像不在这里顶替，详情页要单独展示头像。
 *
 * @param row 资料行；从未补全时为 undefined
 * @param aggregates 本地聚合结果
 * @param view 展示选项
 * @returns 封面地址；三级都没有时返回 null
 */
function authorDetailCoverUrl(
    row: AuthorProfileRow | undefined,
    aggregates: { cover: { albumId: string; seq: number } | null },
    view: PixivAuthorViewOptions,
): string | null {
    const localKey = row?.cover_local_key ?? null
    if (localKey !== null && localKey.length > 0) {
        const signed = view.localUrl?.(localKey) ?? null
        if (signed !== null) {
            return signed
        }
    }
    if (row?.cover_url !== null && row?.cover_url !== undefined && row.cover_url.length > 0) {
        return row.cover_url
    }
    if (aggregates.cover === null) {
        return null
    }
    const signed = view.thumbUrl?.(aggregates.cover.albumId, aggregates.cover.seq) ?? null
    if (signed !== null) {
        return signed
    }
    return null
}

/**
 * 补全作者资料：24 小时内抓过且未要求 refresh 时直接用本地结果。
 *
 * @param options 补全选项
 * @returns 补全后的作者详情
 * @throws {AppError} 作者键不是数字作者 ID 时抛出 BAD_REQUEST（不发上游请求）；
 * 上游请求失败时抛出（本地数据保持不变）
 */
export async function refreshAuthorProfile(
    options: RefreshAuthorProfileOptions,
): Promise<PixivAuthorDetail> {
    assertOnlineAuthorKey(options.userId)
    const now = options.now?.() ?? Date.now()
    const storedNow = toUnixSeconds(now)
    const local = readAuthorDetail(options.database, options.userId, options.view ?? {})
    if (local.fetchedAt > 0) {
        const statusRow = options.database
            .prepare('SELECT status FROM pixiv_authors WHERE user_id = ?')
            .get(options.userId) as { status: string } | undefined
        const unavailable = statusRow?.status === 'missing'
        // 已标记缺失的作者在重试窗口内直接返回本地结论，即使调用方带 refresh 也不重复打上游。
        if (unavailable && now - local.fetchedAt < AUTHOR_MISSING_RETRY_MS) {
            return local
        }
        if (!unavailable && options.refresh !== true && now - local.fetchedAt < PROFILE_FRESH_MS) {
            return local
        }
    }
    let detail: PixivUserDetail
    try {
        detail = await options.client.userDetail(options.userId)
    } catch (error) {
        if (error instanceof AppError && error.code === 'NOT_FOUND') {
            // 上游已删除或不可见：在本地资料表记一笔 missing，之后不再反复请求作者详情。
            options.database
                .prepare(
                    `INSERT INTO pixiv_authors (user_id, fetched_at, status)
                     VALUES (?, ?, 'missing')
                     ON CONFLICT(user_id) DO UPDATE SET
                        status = 'missing',
                        fetched_at = excluded.fetched_at`,
                )
                .run(options.userId, storedNow)
            return readAuthorDetail(options.database, options.userId, options.view ?? {})
        }
        throw error
    }
    // 头像顺手落到 avatar 分区：之后离线也能直接用本地签名地址。
    if (detail.avatarUrl !== null && options.cache) {
        try {
            await options.cache.ensure({ partition: 'avatar', url: detail.avatarUrl })
        } catch {
            // 头像落盘失败不影响资料补全。
        }
    }
    // 作品同步已经写进资料表的封面先读出来：补全不能把它抹成 NULL。
    const existing = options.database
        .prepare(
            `SELECT cover_url, cover_local_key, cover_fetched_at
             FROM pixiv_authors WHERE user_id = ?`,
        )
        .get(options.userId) as AuthorCoverRow | undefined
    const uploaded = await resolveAuthorCover(options, existing)
    options.database
        .prepare(
            `INSERT INTO pixiv_authors
                (user_id, user_name, account, comment, avatar_url, following, total_works,
                 fetched_at, cover_url, cover_local_key, cover_fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
                user_name = CASE
                    WHEN excluded.user_name <> '' THEN excluded.user_name
                    ELSE pixiv_authors.user_name
                END,
                account = excluded.account,
                comment = excluded.comment,
                avatar_url = CASE
                    WHEN excluded.avatar_url IS NOT NULL AND excluded.avatar_url <> ''
                        THEN excluded.avatar_url
                    ELSE pixiv_authors.avatar_url
                END,
                following = excluded.following,
                total_works = excluded.total_works,
                fetched_at = excluded.fetched_at,
                cover_url = COALESCE(excluded.cover_url, pixiv_authors.cover_url),
                cover_local_key = COALESCE(
                    excluded.cover_local_key, pixiv_authors.cover_local_key
                ),
                cover_fetched_at = MAX(
                    excluded.cover_fetched_at, pixiv_authors.cover_fetched_at
                ),
                status = 'ok'`,
        )
        .run(
            detail.userId,
            detail.userName,
            detail.account,
            detail.comment,
            detail.avatarUrl,
            // 上游没回答关注状态时沿用本地记录：每次打开作品都强制补全，冲掉就再也回不来。
            detail.following === null ? (local.following ? 1 : 0) : detail.following ? 1 : 0,
            detail.totalWorks,
            storedNow,
            uploaded.coverUrl,
            uploaded.coverLocalKey,
            toUnixSeconds(uploaded.coverFetchedAt),
        )
    return readAuthorDetail(options.database, options.userId, options.view ?? {})
}

/**
 * 选取作者封面并落盘：资料行已有的封面优先，其次作品同步写下的封面地址。
 *
 * 只在需要时回源一次：`cover_url` 有值且本地没有落盘键时，把这张图落到 cover 分区
 * 并记下缓存键，后续列表直接用签名地址，不必每帧走代理。落盘失败不影响上游地址的写入。
 *
 * @param options 补全选项
 * @param existing 本地资料行的封面列
 * @returns 要写回的封面列；三项都为 null/0 表示保留原值
 */
async function resolveAuthorCover(
    options: RefreshAuthorProfileOptions,
    existing: AuthorCoverRow | undefined,
): Promise<AuthorCoverSnapshot> {
    const coverUrl = existing?.cover_url ?? null
    const coverLocalKey = existing?.cover_local_key ?? null
    const coverFetchedAt = fromUnixSeconds(existing?.cover_fetched_at ?? 0)
    if (coverUrl === null || coverUrl.length === 0 || options.cache === undefined) {
        return { coverUrl, coverLocalKey, coverFetchedAt }
    }
    if (coverLocalKey !== null && coverLocalKey.length > 0) {
        return { coverUrl, coverLocalKey, coverFetchedAt }
    }
    try {
        const entry = await options.cache.ensure({ partition: 'cover', url: coverUrl })
        return {
            coverUrl,
            coverLocalKey: entry.cacheKey,
            coverFetchedAt: coverFetchedAt > 0 ? coverFetchedAt : (options.now?.() ?? Date.now()),
        }
    } catch {
        // 落盘失败保留上游地址，列表仍可走 /pixiv/image 代理展示。
        return { coverUrl, coverLocalKey, coverFetchedAt }
    }
}

/**
 * 写入作者的关注状态（先写上游，再落本地记录）。
 *
 * @param options 写入选项
 * @returns 写入后的关注状态
 * @throws {AppError} 作者键不是数字作者 ID 时抛出 BAD_REQUEST（不发上游请求）；
 * 上游写入失败时抛出（本地记录不变）
 */
export async function setFollow(options: SetPixivFollowOptions): Promise<PixivFollowResult> {
    assertOnlineAuthorKey(options.userId)
    let following = options.following
    if (options.client) {
        const state = await options.client.followUser(options.userId, options.following)
        following = state.following
    }
    options.database
        .prepare(
            `INSERT INTO pixiv_authors (user_id, following) VALUES (?, ?)
             ON CONFLICT(user_id) DO UPDATE SET following = excluded.following`,
        )
        .run(options.userId, following ? 1 : 0)
    return { following }
}

/**
 * 读取标签详情（译名 + 标签详情图标 + 本地聚合），不联网。
 *
 * 作品数先用 instr 做字面量预筛再用 json_each 精确确认，与作品列表的标签筛选同一策略。
 * 图标只认 `cover_source = 'pixpedia'` 的记录，旧版搜索首图/本地代表图不再展示。
 *
 * @param database 应用数据库
 * @param tag 标签原文
 * @param view 展示选项，用于把已落盘的标签图标转成签名地址
 * @returns 标签详情；从未补全过译名时 translatedName 为空串
 */
export function readTagDetail(
    database: AppDatabase,
    tag: string,
    view: PixivTagCoverOptions = {},
): PixivTagDetail {
    const row = database
        .prepare(
            `SELECT translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at,
                    cover_source,
                    (SELECT CASE WHEN cache.source = 'profile' THEN cache.cache_key
                                 ELSE cache.cache_key || '.' || cache.ext END
                     FROM pixiv_image_cache AS cache
                     WHERE cache.partition = 'cover' AND cache.url = pixiv_tags.cover_url
                       AND pixiv_tags.cover_source = 'pixpedia'
                     LIMIT 1) AS cover_cache_key
             FROM pixiv_tags WHERE tag = ?`,
        )
        .get(tag) as
        | {
              translated_name: string
              fetched_at: number
              cover_url: string | null
              cover_local_key: string | null
              cover_fetched_at: number | null
              cover_source: string | null
              cover_cache_key: string | null
          }
        | undefined
    const worksRow = database
        .prepare(
            `SELECT COUNT(*) AS works FROM pixiv_illusts AS w
             WHERE instr(w.tags_json, ?) > 0
               AND EXISTS (SELECT 1 FROM json_each(w.tags_json) AS probe WHERE probe.value = ?)`,
        )
        .get(JSON.stringify(tag), tag) as { works: number } | undefined
    const linkedRow = database
        .prepare(
            `SELECT COUNT(DISTINCT link.illust_id || ':' || link.page_index) AS local_pages,
                    COUNT(*) AS asset_count
             FROM pixiv_illusts AS owner
             JOIN pixiv_links AS link ON link.illust_id = owner.id
             JOIN assets AS asset
                ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
             WHERE asset.deleted_at IS NULL
               AND EXISTS (
                   SELECT 1 FROM json_each(owner.tags_json) AS probe WHERE probe.value = ?
               )`,
        )
        .get(tag) as { local_pages: number; asset_count: number } | undefined
    const fetchedAt = fromUnixSeconds(row?.fetched_at ?? 0)
    const icon = resolveTagIcon(
        {
            cover_url: row?.cover_url ?? null,
            cover_local_key: row?.cover_local_key ?? null,
            cover_cache_key: row?.cover_cache_key ?? null,
            cover_fetched_at: row?.cover_fetched_at ?? null,
            cover_source: row?.cover_source ?? '',
        },
        view,
    )
    return {
        tag,
        translatedName: row?.translated_name ?? '',
        ...icon,
        works: worksRow?.works ?? 0,
        localPages: linkedRow?.local_pages ?? 0,
        assetCount: linkedRow?.asset_count ?? 0,
        fetchedAt,
        complete: fetchedAt > 0,
    }
}

/**
 * 补全标签图标与译名：24 小时内抓过且未要求 refresh 时直接用本地结果。
 *
 * 标签图标只从 Pixiv 标签详情接口 `/ajax/search/tags/{tag}` 的 `pixpedia.image` 获取，
 * 顺手落到 cover 分区并写回 `cover_local_key`；译名仍从一次标签搜索的 `tag_translations`
 * 里按原文精确匹配（该请求失败不阻断图标补全，旧译名保留）。
 * 上游没有图标或没有译名时仍写入补全时间戳，避免每次打开标签都重复请求。
 *
 * @param options 补全选项
 * @returns 补全后的标签详情
 * @throws {AppError} 标签详情请求失败时抛出（本地数据保持不变）
 */
export async function refreshTagProfile(
    options: RefreshTagProfileOptions,
): Promise<PixivTagDetail> {
    const now = options.now?.() ?? Date.now()
    const storedNow = toUnixSeconds(now)
    const view = options.view ?? {}
    const local = readTagDetail(options.database, options.tag, view)
    // 旧版本只用标签搜索补过译名/首图：coverFetchedAt 为 0，仍需用标签详情接口补图标。
    if (
        options.refresh !== true &&
        local.fetchedAt > 0 &&
        local.coverFetchedAt > 0 &&
        now - local.fetchedAt < PROFILE_FRESH_MS
    ) {
        return local
    }
    const existing = options.database
        .prepare('SELECT cover_source AS cover_source FROM pixiv_tags WHERE tag = ?')
        .get(options.tag) as { cover_source: string } | undefined
    const fromTagDetail = existing?.cover_source === 'pixpedia'
    const [info, page] = await Promise.all([
        options.client.tagDetail(options.tag),
        options.client
            .searchIllust({ word: options.tag, offset: 0, limit: 30 })
            .catch((error: unknown) => {
                // 译名搜索失败不能静默：保留旧译名并记录上游错误，图标仍继续补全。
                coreLogger.warn('Pixiv tag translation search failed', {
                    tag: options.tag,
                    error: error instanceof Error ? error.message : String(error),
                })
                return null
            }),
    ])
    const translated =
        page?.tagTranslations.find((item) => item.name === options.tag)?.translatedName ?? ''
    const icon = info.imageUrl
    if (icon === null && fromTagDetail) {
        // 已有标签详情图标但这次上游没配图：保留旧图标，只刷新时间戳与译名。
        options.database
            .prepare(
                `UPDATE pixiv_tags
                 SET translated_name = CASE WHEN ? <> '' THEN ? ELSE translated_name END,
                     fetched_at = ?,
                     cover_fetched_at = ?
                 WHERE tag = ?`,
            )
            .run(translated, translated, storedNow, storedNow, options.tag)
        return readTagDetail(options.database, options.tag, view)
    }
    let coverLocalKey: string | null = null
    if (icon !== null && options.cache) {
        try {
            const entry = await options.cache.ensure({ partition: 'cover', url: icon })
            coverLocalKey = entry.cacheKey
        } catch {
            // 落盘失败保留上游地址，列表仍可走 /pixiv/image 代理展示。
            coverLocalKey = null
        }
    }
    options.database
        .prepare(
            `INSERT INTO pixiv_tags
                (tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at,
                 cover_source)
             VALUES (?, ?, ?, ?, ?, ?, 'pixpedia')
             ON CONFLICT(tag) DO UPDATE SET
                translated_name = CASE
                    WHEN excluded.translated_name <> '' THEN excluded.translated_name
                    ELSE pixiv_tags.translated_name
                END,
                fetched_at = excluded.fetched_at,
                cover_url = excluded.cover_url,
                cover_local_key = excluded.cover_local_key,
                cover_fetched_at = excluded.cover_fetched_at,
                cover_source = 'pixpedia'`,
        )
        .run(options.tag, translated, storedNow, icon, coverLocalKey, storedNow)
    return readTagDetail(options.database, options.tag, view)
}
