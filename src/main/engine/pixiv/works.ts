import { escapeLike } from '../data/util'
import { AppError, parsePixivFilename } from '../../../renderer/contracts'
import type {
    PixivAuthorPage,
    PixivAuthorsQuery,
    PixivOverview,
    PixivTagCoverSource,
    PixivTagPage,
    PixivTagSummary,
    PixivTagsQuery,
    PixivWorkDetail,
    PixivWorkPage,
    PixivWorkSummary,
    PixivWorksQuery,
} from '../../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { authorKeyFilter, authorKeySql, isOnlineAuthorKey } from './author-key'
import type { PixivIllustSearchPage } from './client'
import type { PixivImageCache } from './image-cache'
import { parseJsonStringArray } from './json-array'

/**
 * 相册内「像 Pixiv 图片文件名」的筛选条件。
 *
 * 与同步队列的判定保持一致：`12345678_p0.jpg` 形态，或纯作品号形态。
 */
const PIXIV_ASSET_FILENAME = `(
    filename GLOB '*[0-9]_p[0-9]*'
    OR filename GLOB '[0-9][0-9][0-9][0-9][0-9]*'
)`

/** 未关联作品统计的缓存时长：首页与任务事件都会读，避免每次刷新都扫全表。 */
const UNLINKED_WORK_CACHE_MS = 30_000

/** 未关联作品回查 `pixiv_illusts` 的单批大小，避免撞上 SQLite 的绑定变量上限。 */
const UNLINKED_WORK_QUERY_CHUNK = 400

/** 单页本地映射的来源行。 */
interface WorkLinkRow {
    /** 相册 ID */
    readonly album_id: string
    /** 资产序号 */
    readonly asset_seq: number
    /** 文件名里的页序号，0 起 */
    readonly page_index: number
    /** 全局资产 ID；资产已被回收时可能为 null */
    readonly global_id: string | null
}

/** 作品基础查询行：只来自 `pixiv_illusts` 本表，不含任何关联统计。 */
interface WorkBaseRow {
    /** 插画 ID */
    readonly id: string
    /** 标题 */
    readonly title: string
    /** 作者昵称 */
    readonly user_name: string
    /** 作者 ID */
    readonly user_id: string | null
    /** 总页数 */
    readonly page_count: number
    /** 原文标签 JSON */
    readonly tags_json: string
    /** 译名标签 JSON */
    readonly translated_tags_json: string
    /** 是否动图 */
    readonly is_ugoira: number
    /** 缓存状态 */
    readonly status: string
    /** 抓取时间戳 */
    readonly fetched_at: number
    /** 方形缩略图地址 */
    readonly thumb_url: string | null
    /** 作品类型 */
    readonly illust_type: string
    /** 发布时间（ISO 8601） */
    readonly create_date: string | null
    /** 分级 */
    readonly x_restrict: number
    /** 上游内容分级 */
    readonly sanity_level: number
    /** 统计 JSON */
    readonly stats_json: string
    /** 系列 ID */
    readonly series_id: string | null
    /** 系列标题 */
    readonly series_title: string | null
    /** 系列序号 */
    readonly series_order: number | null
    /** 作品简介 */
    readonly description: string
    /** 上游首图宽度；本地资产缺失时供瀑布流按真实比例排版 */
    readonly width: number | null
    /** 上游首图高度 */
    readonly height: number | null
    /** 最近一次数据来源 */
    readonly origin: string
    /** 是否曾经在本地存在过 */
    readonly has_local_ever: number
}

/** 作品关联统计行：一次批量聚合算出，再按插画 ID 合并。 */
interface WorkStatsRow {
    /** 插画 ID */
    readonly illust_id: string
    /** 本机去重后的已登记页数 */
    readonly local_pages: number
    /** 本机关联资产数 */
    readonly asset_count: number
    /** 第一条关联资产的相册 ID */
    readonly first_album_id: string | null
    /** 第一条关联资产的序号 */
    readonly first_seq: number | null
    /** 第一条关联资产的原图宽度；用于瀑布流按真实比例排版 */
    readonly first_width: number | null
    /** 第一条关联资产的原图高度 */
    readonly first_height: number | null
}

/** 作品汇总查询行：基础列 + 关联统计。 */
interface WorkRow extends WorkBaseRow, Omit<WorkStatsRow, 'illust_id'> {}

/** 作者汇总查询行。 */
interface AuthorRow {
    /** 作者键：数字作者 ID，或 `name:<昵称>` 的仅本地键 */
    readonly user_id: string
    /** 作者昵称 */
    readonly user_name: string
    /** 作品数 */
    readonly works: number
    /** 已登记页数 */
    readonly local_pages: number
    /** 关联资产数 */
    readonly asset_count: number
    /** 作品方形缩略图；作品缓存为空时为 null */
    readonly cover_thumb_url: string | null
    /** 资料表里的已落盘封面键；没有时为 null */
    readonly cover_local_key: string | null
    /** 资料表里的上游封面地址；没有时为 null */
    readonly cover_url: string | null
    /** 作者头像原始地址；资料表里没有头像时为 null */
    readonly avatar_url: string | null
    /** 头像已落盘缓存键；没有缓存时为 null */
    readonly avatar_local_key: string | null
    /** 最近补全时间戳；未补全时为 0 */
    readonly profile_fetched_at: number
    /** 是否有上游作者 ID */
    readonly profile_id: string | null
}

/** 标签汇总查询行。 */
interface TagRow {
    /** 标签原文 */
    readonly tag: string
    /** 作品数 */
    readonly works: number
    /** 已登记页数 */
    readonly local_pages: number
    /** 译名；资料表与作品译名都没有时为空串 */
    readonly translated_name: string | null
    /** 本地代表图：含该标签的最新一条本地资产（相册 ID + 序号）；没有本地资产时为 null */
    readonly cover_album_id: string | null
    /** 本地代表图的资产序号 */
    readonly cover_seq: number | null
    /** 资料表里的推荐图已落盘键；没有时为 null */
    readonly cover_local_key: string | null
    /** 推荐图 URL 在图片缓存索引里的键；旧数据未回写 cover_local_key 时兜底 */
    readonly cover_cache_key: string | null
    /** 资料表里的标签推荐图原始地址；没有时为 null */
    readonly cover_url: string | null
    /** 推荐图抓取时间戳；0 表示从未抓取 */
    readonly cover_fetched_at: number | null
}

/**
 * 构造标签代表图「最新本地资产」的 CTE。
 *
 * 语义与旧实现保持一致：每个标签先按 `fetched_at DESC, id DESC` 选出最新作品，
 * 再取该作品在本机最早登记的有效资产。差别只在资产这一级——旧实现直接用的是
 * 作品的上游缩略图，现在换成真实存在的本地资产，回收站里的行不参与。
 * 最新作品恰好没有本地资产时整级为空，交由上层回退到 Pixiv 推荐图。
 */
const tagLocalCoverCte = `WITH tag_page AS (
    SELECT tag.value AS tag, w.id AS illust_id, w.fetched_at AS fetched_at
    FROM pixiv_illusts AS w, json_each(w.tags_json) AS tag
    WHERE tag.value <> ''
), tag_rank AS (
    SELECT tag, illust_id,
           ROW_NUMBER() OVER (
               PARTITION BY tag ORDER BY fetched_at DESC, illust_id DESC
           ) AS work_rank
    FROM tag_page
), tag_asset AS (
    SELECT rank.tag AS tag, link.album_id AS album_id, link.asset_seq AS asset_seq,
           ROW_NUMBER() OVER (
               PARTITION BY rank.tag
               ORDER BY link.album_id ASC, link.asset_seq ASC
           ) AS asset_rank
    -- 用 CROSS JOIN 钉住驱动顺序（标签排名 → 链接 → 资产）：交给优化器自选会先从 assets 扫描，
    -- 再对每个资产反查排名，3082 作品 / 8763 资产时耗时 8 秒；钉住顺序后是 30 毫秒。
    FROM tag_rank AS rank
    CROSS JOIN pixiv_links AS link ON link.illust_id = rank.illust_id
    CROSS JOIN assets AS asset ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
    WHERE rank.work_rank = 1 AND asset.deleted_at IS NULL
)`

/** 作品列表与详情的展示选项。 */
export interface PixivWorkViewOptions {
    /** 是否允许 R-18 / R-18G 作品；默认 false，列表按 x_restrict 过滤 */
    readonly allowR18?: boolean
    /**
     * 为本地资产生成 256 档缩略图签名地址。
     *
     * 省略时封面一律为 null：查询层不持有媒体签名密钥，也不应该联网取 Pixiv 原图。
     */
    readonly thumbUrl?: (albumId: string, seq: number) => string | null
}

/**
 * 标签代表图的展示选项。
 *
 * 三级回退的地址来源全部由调用方注入：查询层既不持有签名密钥，也不联网抓推荐图。
 */
export interface PixivTagCoverOptions {
    /**
     * 把已落盘的缓存键转成可直接放进图片地址的签名地址（`pxcache://`）。
     *
     * 省略时已落盘的推荐图与本地图都无法展示，只剩占位。
     */
    readonly localUrl?: (cacheKey: string) => string | null
    /**
     * 把已落盘的作者头像缓存键转成签名地址。
     *
     * 省略时头像只保留上游地址，离线模式无法显示已缓存头像。
     */
    readonly avatarUrl?: (cacheKey: string) => string | null
    /**
     * 把「相册 + 资产序号」转成本地缩略图地址。
     *
     * 省略时跳过「标签最新本地图」这一级，直接回退到已落盘的推荐图。
     */
    readonly thumbUrl?: (albumId: string, seq: number) => string | null
}

/**
 * 标签推荐图的补全选项。
 *
 * 与 {@link PixivTagSummary} 的分工：列表只读本地已有结果，抓取由此处的显式调用触发，
 * 避免列表查询隐式联网。
 */
export interface RefreshTagCoversOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 待补全的标签原文；去重后按顺序处理，每批最多 20 个 */
    readonly tags: readonly string[]
    /** Pixiv 客户端，只用 `searchIllust` */
    readonly client: {
        /**
         * 按标签搜索插画（固定 sort=date_desc）。
         *
         * @param options 搜索参数
         * @returns 搜索分页
         */
        searchIllust(options: {
            /** 搜索词 */
            readonly word: string
            /** 起始偏移 */
            readonly offset?: number
            /** 单页数量 */
            readonly limit?: number
            /** 排序方式 */
            readonly order?: 'date_desc' | 'date_asc' | 'popular_desc'
        }): Promise<PixivIllustSearchPage>
    }
    /** 图片缓存；省略时只记录上游地址，不落盘 */
    readonly cache?: PixivImageCache
    /** 推荐图新鲜窗口（毫秒），默认 7 天 */
    readonly freshMs?: number
    /** 注入时钟，默认当前时间 */
    readonly now?: () => number
    /**
     * 单标签失败回调；省略时错误上抛。
     *
     * @param tag 标签原文
     * @param error 失败原因
     * @returns 无
     */
    readonly onError?: (tag: string, error: unknown) => void
}

/** 标签推荐图补全结果。 */
export interface RefreshTagCoversResult {
    /** 本次真正抓取（或命中缓存）的标签数 */
    readonly fetched: number
    /** 因 7 天内抓过而跳过的标签数 */
    readonly skipped: number
    /** 抓取失败（含上游没有图）的标签数 */
    readonly failed: number
}

/** 导出用的全量本地 Pixiv 数据快照。 */
export interface PixivExportSnapshot {
    /** 全部作品（含分页映射） */
    readonly works: PixivWorkDetail[]
    /** 全部作者汇总 */
    readonly authors: PixivAuthorPage['items']
    /** 全部标签汇总 */
    readonly tags: PixivTagSummary[]
    /** 全部关联行 */
    readonly links: readonly {
        /** 相册 ID */
        readonly albumId: string
        /** 资产序号 */
        readonly seq: number
        /** 插画 ID */
        readonly illustId: string
        /** 页序号，0 起 */
        readonly pageIndex: number
    }[]
}

/**
 * 把尺寸收敛成可用的正数。
 *
 * 0 与负数来自旧库脏数据，不能当尺寸用；返回 null 让界面回落到 3:4 占位。
 *
 * @param value 原始尺寸
 * @returns 正数尺寸或 null
 */
function positive(value: number | null | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** 作品基础列查询：只读 `pixiv_illusts` 本表，排序与游标全部走索引。 */
const workColumns = `SELECT
    w.id AS id, w.title AS title, w.user_name AS user_name, w.user_id AS user_id,
    w.page_count AS page_count, w.tags_json AS tags_json,
    w.translated_tags_json AS translated_tags_json, w.is_ugoira AS is_ugoira,
    w.status AS status, w.fetched_at AS fetched_at, w.thumb_url AS thumb_url,
    w.illust_type AS illust_type, w.create_date AS create_date, w.x_restrict AS x_restrict,
    w.sanity_level AS sanity_level, w.stats_json AS stats_json,
    w.series_id AS series_id, w.series_title AS series_title, w.series_order AS series_order,
    w.description AS description, w.width AS width, w.height AS height,
    w.origin AS origin, w.has_local_ever AS has_local_ever
FROM pixiv_illusts AS w`

/** 一次批量聚合关联统计时，单条语句最多带的作品数，避免撞上 SQLite 的参数上限。 */
const statsBatchSize = 200

/**
 * 构造按作品 ID 批量聚合关联统计的 SQL。
 *
 * 只扫描一页内的作品，而不是对 `pixiv_illusts` 的每一行做相关子查询。
 * `first_album_id`/`first_seq` 取「album_id 最小且 asset_seq 最小」的那一行：
 * 先在内层用窗口函数标出每个作品按 (album_id, asset_seq) 排序的第一行，再在外层聚合，
 * 比「另查一次 IN 列表再 GROUP BY 取 MIN」少一次扫描。
 *
 * @param count 占位符个数
 * @returns SQL 文本
 */
function buildWorkStatsSql(count: number): string {
    const placeholders = Array.from({ length: count }, () => '?').join(', ')
    return `SELECT
    stats.illust_id AS illust_id,
    COUNT(DISTINCT stats.page_index) AS local_pages,
    COUNT(*) AS asset_count,
    MIN(CASE WHEN stats.first_rank = 1 THEN stats.album_id END) AS first_album_id,
    MIN(CASE WHEN stats.first_rank = 1 THEN stats.asset_seq END) AS first_seq,
    MIN(CASE WHEN stats.first_rank = 1 THEN stats.width END) AS first_width,
    MIN(CASE WHEN stats.first_rank = 1 THEN stats.height END) AS first_height
FROM (
    -- 直接 JOIN assets 取尺寸：EXISTS 只能判存在，瀑布流还要按真实比例排版。
    SELECT link.illust_id AS illust_id, link.album_id AS album_id,
           link.asset_seq AS asset_seq, link.page_index AS page_index,
           asset.width AS width, asset.height AS height,
           ROW_NUMBER() OVER (
               PARTITION BY link.illust_id
               ORDER BY link.album_id ASC, link.asset_seq ASC
           ) AS first_rank
    FROM pixiv_links AS link
    JOIN assets AS asset
      ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
     AND asset.deleted_at IS NULL
    WHERE link.illust_id IN (${placeholders})
) AS stats
GROUP BY stats.illust_id`
}

/**
 * 批量读取一批作品的关联统计。
 *
 * @param database 应用数据库
 * @param illustIds 作品 ID 列表；超过单批上限时自动分批
 * @returns 插画 ID 到统计行的映射；没有关联资产的作品不会出现在结果里
 */
function readWorkStats(
    database: AppDatabase,
    illustIds: readonly string[],
): Map<string, WorkStatsRow> {
    const stats = new Map<string, WorkStatsRow>()
    for (let start = 0; start < illustIds.length; start += statsBatchSize) {
        const batch = illustIds.slice(start, start + statsBatchSize)
        const rows = database
            .prepare(buildWorkStatsSql(batch.length))
            .all(...batch) as unknown as WorkStatsRow[]
        for (const row of rows) {
            stats.set(row.illust_id, row)
        }
    }
    return stats
}

/**
 * 把基础行与关联统计合并成完整查询行。
 *
 * @param row 基础行
 * @param stats 该作品的统计；没有关联资产时为空
 * @returns 完整查询行
 */
function mergeWorkStats(row: WorkBaseRow, stats: WorkStatsRow | undefined): WorkRow {
    return {
        ...row,
        local_pages: stats?.local_pages ?? 0,
        asset_count: stats?.asset_count ?? 0,
        first_album_id: stats?.first_album_id ?? null,
        first_seq: stats?.first_seq ?? null,
        first_width: stats?.first_width ?? null,
        first_height: stats?.first_height ?? null,
    }
}

/** 标签推荐图的新鲜窗口：7 天内抓过的不再回源，与缺失标记同一口径。 */
const TAG_COVER_FRESH_MS = 7 * 24 * 60 * 60 * 1000

/** 单次补全最多处理的标签数，避免一次滚动触发上百次串行请求。 */
const TAG_COVER_BATCH_LIMIT = 20

/** 标签推荐图搜索用的单页数量；只取首条，多取几条用于跳过缺方图的条目。 */
const TAG_COVER_SEARCH_LIMIT = 10

/**
 * 作者汇总查询。
 *
 * 分组键是「作者键」而不是裸 `user_id`：有作者 ID 的作品按 ID 聚合，
 * 缺作者 ID 的历史数据按昵称聚合成 `name:<昵称>`，因此收藏资料库早期同步进来的
 * 作品也能出现在作者列表里。昵称为空的行无法按键区分，直接排除，避免聚成一坨。
 *
 * 分两步聚合：base 只按作者键分组算作品数与代表行（昵称、封面），
 * linked 一次扫描把关联资产按作者键分组，最后左连接合并；
 * 旧实现把关联统计写成按作者的相关子查询，复杂度是 作者数 × 关联数。
 * 头像与封面按主键左连接资料表补上：只有数字作者键能命中，仅本地昵称键天然没有资料，
 * 也不拿封面顶替。外层再包一层，供 keyset 过滤与排序复用。
 */
const authorAggregate = `WITH keyed AS (
    SELECT id, user_name, thumb_url, fetched_at,
           ${authorKeySql('')} AS author_key
    FROM pixiv_illusts
    WHERE user_name <> ''
), ranked AS (
    SELECT author_key, user_name, thumb_url,
           ROW_NUMBER() OVER (
               PARTITION BY author_key ORDER BY fetched_at DESC, id DESC
           ) AS row_rank,
           ROW_NUMBER() OVER (
               PARTITION BY author_key, thumb_url IS NOT NULL
               ORDER BY fetched_at DESC, id DESC
           ) AS cover_rank
    FROM keyed
), base AS (
    SELECT author_key AS user_id,
           MAX(CASE WHEN row_rank = 1 THEN user_name END) AS user_name,
           MAX(CASE WHEN cover_rank = 1 THEN thumb_url END) AS cover_thumb_url,
           COUNT(*) AS works
    FROM ranked
    GROUP BY author_key
), linked AS (
    SELECT owned.author_key AS user_id,
           COUNT(DISTINCT link.illust_id || ':' || link.page_index) AS local_pages,
           COUNT(*) AS asset_count
    FROM pixiv_links AS link
    JOIN keyed AS owned ON owned.id = link.illust_id
    JOIN assets AS asset ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
    WHERE asset.deleted_at IS NULL
    GROUP BY owned.author_key
)
SELECT base.user_id AS user_id, base.user_name AS user_name, base.works AS works,
       COALESCE(linked.local_pages, 0) AS local_pages,
       COALESCE(linked.asset_count, 0) AS asset_count,
       base.cover_thumb_url AS cover_thumb_url,
       profile.cover_local_key AS cover_local_key,
       profile.cover_url AS cover_url,
       profile.avatar_url AS avatar_url,
       (SELECT CASE WHEN cache.source = 'profile' THEN cache.cache_key
                    ELSE cache.cache_key || '.' || cache.ext END
        FROM pixiv_image_cache AS cache
        WHERE cache.partition = 'avatar' AND cache.url = profile.avatar_url
        LIMIT 1) AS avatar_local_key,
       COALESCE(profile.fetched_at, 0) AS profile_fetched_at,
       profile.user_id AS profile_id
FROM base
LEFT JOIN linked ON linked.user_id = base.user_id
LEFT JOIN pixiv_authors AS profile ON profile.user_id = base.user_id`

/**
 * 构造标签汇总查询。
 *
 * 先把「每个标签的作品数」「每个标签的本地页数」「每个标签的最新本地资产」各自算完再连接；
 * 旧实现把后两项写成按标签的相关子查询，逐标签重扫全部关联，复杂度是 标签数 × 关联数。
 * 代表图不再取作品的上游缩略图，而是「该标签最新作品的本地资产」与资料表里的推荐图，
 * 三级回退在映射阶段完成，SQL 只把三种来源一并取出。
 * 译名与推荐图只取标签资料表，未补全时分别为空串与 null。
 *
 * @param search LIKE 模式；null 表示不按标签名筛选
 * @returns 汇总 SQL
 */
function buildTagAggregate(search: string | null): string {
    // 标签名筛选放进聚合 CTE 内部，先筛后分页；不再截断标签词表，稀有标签也能翻到。
    const filter = search === null ? '' : ` AND tag.value LIKE ? ESCAPE '\\'`
    return `${tagLocalCoverCte}, counts AS (
    SELECT tag.value AS tag, COUNT(DISTINCT w.id) AS works
    FROM pixiv_illusts AS w, json_each(w.tags_json) AS tag
    WHERE tag.value <> ''${filter}
    GROUP BY tag.value
), local_cover AS (
    SELECT tag AS tag, album_id AS cover_album_id, asset_seq AS cover_seq
    FROM tag_asset
    WHERE asset_rank = 1
), linked AS (
    SELECT tag.value AS tag,
           COUNT(DISTINCT link.illust_id || ':' || link.page_index) AS local_pages
    FROM pixiv_illusts AS owner
    JOIN pixiv_links AS link ON link.illust_id = owner.id
    JOIN assets AS asset ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
    JOIN json_each(owner.tags_json) AS tag ON tag.value <> ''
    WHERE asset.deleted_at IS NULL
    GROUP BY tag.value
)
SELECT counts.tag AS tag, counts.works AS works,
       COALESCE(linked.local_pages, 0) AS local_pages,
       COALESCE(profile.translated_name, '') AS translated_name,
       local_cover.cover_album_id AS cover_album_id,
       local_cover.cover_seq AS cover_seq,
       profile.cover_local_key AS cover_local_key,
       (SELECT CASE WHEN cache.source = 'profile' THEN cache.cache_key
                    ELSE cache.cache_key || '.' || cache.ext END
        FROM pixiv_image_cache AS cache
        WHERE cache.partition = 'cover' AND cache.url = profile.cover_url
        LIMIT 1) AS cover_cache_key,
       profile.cover_url AS cover_url,
       profile.cover_fetched_at AS cover_fetched_at
FROM counts
LEFT JOIN linked ON linked.tag = counts.tag
LEFT JOIN local_cover ON local_cover.tag = counts.tag
LEFT JOIN pixiv_tags AS profile ON profile.tag = counts.tag`
}

/**
 * 生成 keyset 游标。
 *
 * 排序值与唯一键都先做 URL 编码再用冒号拼接：作者键是 `name:<昵称>`、
 * 标签也可能带冒号，编码之后冒号只作为分隔符出现，解析不会被键内部破坏。
 *
 * @param value 排序值
 * @param key 唯一键
 * @returns 游标文本
 */
function buildCursor(value: string | number, key: string): string {
    return `${encodeURIComponent(String(value))}:${encodeURIComponent(key)}`
}

/**
 * 解析 keyset 游标。
 *
 * @param cursor 游标文本
 * @returns 排序值与唯一键；格式非法返回 null
 */
function decodeCursor(cursor: string): { value: string; key: string } | null {
    const separator = cursor.indexOf(':')
    if (separator <= 0 || separator === cursor.length - 1) {
        return null
    }
    try {
        const value = decodeURIComponent(cursor.slice(0, separator))
        const key = decodeURIComponent(cursor.slice(separator + 1))
        return value.length > 0 && key.length > 0 ? { value, key } : null
    } catch {
        return null
    }
}

/**
 * 解析统计 JSON。
 *
 * 旧库缺列时是空对象；脏数据不能拖垮列表，非法值统一按 0。
 *
 * @param raw 统计 JSON 文本
 * @returns 浏览、收藏与评论数
 */
function parseStats(raw: string): { views: number; bookmarks: number; comments: number } {
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const count = (value: unknown): number =>
            typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
        return {
            views: count(parsed['views']),
            bookmarks: count(parsed['bookmarks']),
            comments: count(parsed['comments']),
        }
    } catch {
        return { views: 0, bookmarks: 0, comments: 0 }
    }
}

/**
 * 把作品行映射为列表项。
 *
 * @param row 查询行
 * @param view 展示选项
 * @returns 作品列表项
 */
function toWorkSummary(row: WorkRow, view: PixivWorkViewOptions = {}): PixivWorkSummary {
    const summary: PixivWorkSummary = {
        illustId: row.id,
        title: row.title,
        userName: row.user_name,
        userId: row.user_id,
        pageCount: row.page_count,
        tags: parseJsonStringArray(row.tags_json),
        translatedTags: parseJsonStringArray(row.translated_tags_json),
        isUgoira: row.is_ugoira === 1,
        status: row.status === 'missing' ? 'missing' : 'ok',
        fetchedAt: row.fetched_at,
        localPages: row.local_pages,
        assetCount: row.asset_count,
        coverThumbUrl: null,
        // 优先用本地首张资产的真实尺寸；未下载时回退上游首图宽高，
        // 这样瀑布流不会因为「本地资产缺失」全部退化成同一比例。
        coverWidth: positive(row.first_width) ?? positive(row.width),
        coverHeight: positive(row.first_height) ?? positive(row.height),
        remoteThumbUrl: row.thumb_url,
        illustType:
            row.illust_type === 'manga' || row.illust_type === 'ugoira'
                ? row.illust_type
                : 'illust',
        createDate: row.create_date,
        xRestrict: row.x_restrict === 1 ? 1 : row.x_restrict === 2 ? 2 : 0,
        sanityLevel: row.sanity_level > 0 ? row.sanity_level : 1,
        stats: parseStats(row.stats_json),
        description: row.description,
        origin: row.origin === 'online' ? 'online' : 'local',
        hasLocalEver: row.has_local_ever === 1,
        series:
            row.series_id !== null && row.series_title !== null
                ? {
                      id: row.series_id,
                      title: row.series_title,
                      order: row.series_order ?? 0,
                  }
                : null,
    }
    if (row.first_album_id !== null && row.first_seq !== null) {
        summary.firstLocal = { albumId: row.first_album_id, seq: row.first_seq }
        summary.coverThumbUrl = view.thumbUrl?.(row.first_album_id, row.first_seq) ?? null
    }
    return summary
}

/**
 * 计算作者封面的三级回退：已落盘封面 → 上游封面地址 → 作品方形缩略图 → 头像。
 *
 * 已落盘封面用签名地址，其余都是原始地址，渲染层必须经 /pixiv/image 代理；
 * 头像排在最后，是因为封面缺失时拿头像顶替比空占位更容易认人。
 *
 * @param row 作者汇总行
 * @param view 标签与封面的展示选项
 * @returns 封面地址；四级都没有时返回 null
 */
function authorCoverUrl(row: AuthorRow, view: PixivTagCoverOptions): string | null {
    if (row.cover_local_key !== null && row.cover_local_key.length > 0) {
        const signed = view.localUrl?.(row.cover_local_key) ?? null
        if (signed !== null) {
            return signed
        }
    }
    return authorRemoteCoverUrl(row)
}

/**
 * 计算作者封面的上游地址：资料封面 → 作品方形缩略图 → 头像。
 *
 * 这个地址永远不经本地签名，渲染层拿到后按 /pixiv/image 代理；
 * 与 {@link authorCoverUrl} 成对返回，本地封面 404 时可以无缝回退。
 *
 * @param row 作者汇总行
 * @returns 上游封面地址；都没有时为 null
 */
function authorRemoteCoverUrl(row: AuthorRow): string | null {
    if (row.cover_url !== null && row.cover_url.length > 0) {
        return row.cover_url
    }
    if (row.cover_thumb_url !== null && row.cover_thumb_url.length > 0) {
        return row.cover_thumb_url
    }
    return row.avatar_url !== null && row.avatar_url.length > 0 ? row.avatar_url : null
}

/**
 * 判断作者资料是否已补全。
 *
 * 口径：资料表里已有上游作者 ID（即资料行存在），或聚合出了译名以外的可用资料
 * （头像 / 封面 / 补全时间戳）即为 true。仅本地昵称键的作者永远为 false。
 *
 * @param row 作者汇总行
 * @returns 是否已补全
 */
function isAuthorComplete(row: AuthorRow): boolean {
    if (row.profile_id !== null && row.profile_id.length > 0) {
        return true
    }
    return (
        (row.avatar_url !== null && row.avatar_url.length > 0) ||
        (row.cover_url !== null && row.cover_url.length > 0) ||
        (row.cover_local_key !== null && row.cover_local_key.length > 0) ||
        row.profile_fetched_at > 0
    )
}

/**
 * 计算标签代表图的三级回退：最新本地图 → 已落盘推荐图 → 推荐图原始地址 → 占位。
 *
 * 本地图是 256 档签名地址，命中即用；已落盘的推荐图同样转成签名地址；
 * 都没有时回落上游推荐图地址（渲染层代理）；仍没有就是占位，
 * 这时前端只画骨架，不请求任何图片。
 *
 * @param row 标签汇总行
 * @param view 标签与封面的展示选项
 * @returns 代表图地址、来源与抓取时间
 */
function resolveTagCover(
    row: TagRow,
    view: PixivTagCoverOptions,
): {
    coverLocalUrl: string | null
    coverRemoteUrl: string | null
    coverSource: PixivTagCoverSource
    coverFetchedAt: number
} {
    const coverFetchedAt = row.cover_fetched_at ?? 0
    if (row.cover_album_id !== null && row.cover_seq !== null) {
        const local = view.thumbUrl?.(row.cover_album_id, row.cover_seq) ?? null
        if (local !== null) {
            return {
                coverLocalUrl: local,
                coverRemoteUrl: null,
                coverSource: 'local',
                coverFetchedAt,
            }
        }
    }
    const hasRemote = row.cover_url !== null && row.cover_url.length > 0
    const localKey =
        row.cover_cache_key !== null && row.cover_cache_key.length > 0
            ? row.cover_cache_key
            : row.cover_local_key
    if (localKey !== null && localKey.length > 0) {
        const signed = view.localUrl?.(localKey) ?? null
        if (signed !== null) {
            return {
                coverLocalUrl: signed,
                coverRemoteUrl: hasRemote ? row.cover_url : null,
                coverSource: 'local',
                coverFetchedAt,
            }
        }
    }
    if (hasRemote) {
        return {
            coverLocalUrl: null,
            coverRemoteUrl: row.cover_url,
            coverSource: 'remote',
            coverFetchedAt,
        }
    }
    return { coverLocalUrl: null, coverRemoteUrl: null, coverSource: 'placeholder', coverFetchedAt }
}

/**
 * 查询作品列表。
 *
 * 每页多取一条用于判断是否还有下一页；排序键值随游标回传，翻页不重不漏。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param limit 每页条数；null 表示不分页（导出用）
 * @returns 作品分页
 * @throws {AppError} 游标非法时抛出 BAD_REQUEST
 */
function queryWorks(
    database: AppDatabase,
    query: PixivWorksQuery,
    limit: number | null,
    view: PixivWorkViewOptions = {},
): PixivWorkPage {
    const sort = query.sort ?? 'updated'
    const direction = query.direction ?? 'desc'
    const operator = direction === 'desc' ? '<' : '>'
    const orderColumn =
        sort === 'title' ? 'w.title' : sort === 'pages' ? 'w.page_count' : 'w.fetched_at'
    const conditions: string[] = []
    const params: (string | number)[] = []
    if (query.search) {
        const pattern = `%${escapeLike(query.search)}%`
        conditions.push(`(w.title LIKE ? ESCAPE '\\' OR w.user_name LIKE ? ESCAPE '\\')`)
        params.push(pattern, pattern)
    }
    if (query.authorId) {
        // 作者键有两种写法：数字作者 ID 精确匹配 user_id；`name:<昵称>` 匹配
        // 作者 ID 为空的历史数据，与作者聚合的分组口径一致。
        const authorFilter = authorKeyFilter('w.', query.authorId)
        conditions.push(authorFilter.clause)
        params.push(...authorFilter.params)
    }
    if (query.seriesId) {
        // 系列篇章：按本地 series_id 精确匹配，离线也能列出全部话。
        conditions.push('w.series_id = ?')
        params.push(query.seriesId)
    }
    if (view.allowR18 !== true) {
        // 默认隐藏 R-18 / R-18G：过滤放在 SQL 层，分页与总数口径一致。
        conditions.push('w.x_restrict = 0')
    }
    if (query.localOnly === true) {
        // “本地存在过”包含已删除的作品：标记只增不减，删除链接不会回退。
        conditions.push('w.has_local_ever = 1')
    }
    if (query.tag) {
        // 先用 instr 做字面量子串预筛：标签在 JSON 数组里带引号，
        // 因此 search 值为 JSON.stringify(tag) 时命中即等价（含引号、反斜杠都能对上），
        // 字符串扫描比逐行解析 JSON 便宜得多；再用 EXISTS 做精确确认以保持语义。
        conditions.push(
            'instr(w.tags_json, ?) > 0 AND EXISTS (SELECT 1 FROM json_each(w.tags_json) AS probe WHERE probe.value = ?)',
        )
        params.push(JSON.stringify(query.tag), query.tag)
    }
    // 总数只按筛选条件统计：游标是分页状态，不应让「共 N 件」随着滚动变小。
    const filterConditions = [...conditions]
    const filterParams = [...params]
    if (query.cursor) {
        const decoded = decodeCursor(query.cursor)
        if (!decoded) {
            throw new AppError('BAD_REQUEST', '作品游标格式不正确')
        }
        const value = sort === 'title' ? decoded.value : Number(decoded.value)
        if (sort !== 'title' && !Number.isFinite(value)) {
            throw new AppError('BAD_REQUEST', '作品游标格式不正确')
        }
        conditions.push(
            `(${orderColumn} ${operator} ? OR (${orderColumn} = ? AND w.id ${operator} ?))`,
        )
        params.push(value as string | number, value as string | number, decoded.key)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const offset = query.offset ?? 0
    const pagination =
        limit === null
            ? ''
            : `LIMIT ${String(limit + 1)}${offset > 0 ? ` OFFSET ${String(offset)}` : ''}`
    // 第一段：只查 pixiv_illusts 本表，不带任何关联统计子查询。
    const rows = database
        .prepare(
            `${workColumns} ${where} ORDER BY ${orderColumn} ${direction === 'desc' ? 'DESC' : 'ASC'}, w.id ${direction === 'desc' ? 'DESC' : 'ASC'} ${pagination}`,
        )
        .all(...params) as unknown as WorkBaseRow[]
    const page = limit === null ? rows : rows.slice(0, limit)
    // 总数与列表共用同一份筛选谓词（不含游标），避免筛选条件在两处漂移。
    const filterWhere = filterConditions.length > 0 ? `WHERE ${filterConditions.join(' AND ')}` : ''
    const totalRow = database
        .prepare(`SELECT COUNT(*) AS total FROM pixiv_illusts AS w ${filterWhere}`)
        .get(...filterParams) as { total: number } | undefined
    // 第二段：只对本页作品做一次批量聚合，再按插画 ID 合并。
    const stats = readWorkStats(
        database,
        page.map((row) => row.id),
    )
    const merged = page.map((row) => mergeWorkStats(row, stats.get(row.id)))
    const last = merged.at(-1)
    const nextCursor =
        limit !== null && rows.length > limit && last
            ? buildCursor(
                  sort === 'title'
                      ? last.title
                      : sort === 'pages'
                        ? last.page_count
                        : last.fetched_at,
                  last.id,
              )
            : null
    return {
        items: merged.map((row) => toWorkSummary(row, view)),
        nextCursor,
        total: totalRow?.total ?? 0,
    }
}

/**
 * 读取作品详情（含每页本地映射）。
 *
 * 只读本地缓存与 pixiv_links，不联网；页数取作品页数、分页地址数与已登记页数的最大值，
 * 缺页以 null 字段表示，方便界面直接渲染出「哪几页还没下」。
 *
 * @param database 应用数据库
 * @param illustId 插画 ID
 * @param view 展示选项，用于给封面生成缩略图地址
 * @returns 作品详情；本地没有该作品时返回 null
 */
export function readPixivWorkDetail(
    database: AppDatabase,
    illustId: string,
    view: PixivWorkViewOptions = {},
): PixivWorkDetail | null {
    const base = database.prepare(`${workColumns} WHERE w.id = ?`).get(illustId) as
        WorkBaseRow | undefined
    if (!base) {
        return null
    }
    const row = mergeWorkStats(base, readWorkStats(database, [illustId]).get(illustId))
    const summary = toWorkSummary(row, view)
    const links = database
        .prepare(
            `SELECT link.album_id AS album_id, link.asset_seq AS asset_seq,
                    link.page_index AS page_index, asset.global_id AS global_id
             FROM pixiv_links AS link
             LEFT JOIN assets AS asset
                ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
                   AND asset.deleted_at IS NULL
             WHERE link.illust_id = ?
             ORDER BY link.page_index ASC, link.album_id ASC, link.asset_seq ASC`,
        )
        .all(illustId) as unknown as WorkLinkRow[]
    const pageUrls = readPageUrls(database, illustId)
    const byPage = new Map<number, WorkLinkRow>()
    for (const link of links) {
        if (!byPage.has(link.page_index)) {
            byPage.set(link.page_index, link)
        }
    }
    const highestLinked = links.reduce((max, link) => Math.max(max, link.page_index), -1)
    const pageCount = Math.max(
        row.page_count,
        pageUrls.length,
        highestLinked + 1,
        summary.localPages,
    )
    // 防御异常数据：页数上限 200，避免脏数据生成超大数组。
    const pages = Array.from({ length: Math.min(pageCount, 200) }, (_item, index) => {
        const link = byPage.get(index)
        // 分页原图地址可能整体缺失（早期缓存或分组未下发）：按封面里的 _p0_
        // 改写成 _p{i}_ 得到该页自己的方形/中等缩略图，不能拿第 1 页方图顶替所有页。
        const remoteThumb = derivePixivPageThumbUrl(row.thumb_url, index)
        return {
            pageIndex: index + 1,
            seq: link ? link.asset_seq : null,
            albumId: link ? link.album_id : null,
            assetId: link?.global_id ?? null,
            thumbUrl: pageUrls[index] ?? remoteThumb,
            remoteThumbUrl: remoteThumb,
        }
    })
    return { ...summary, pages }
}

/**
 * 由作品封面地址推导某一页的上游缩略图地址。
 *
 * Pixiv 的方形/中等缩略图文件名带 _p0_（第 1 页）；第 N 页只需把它改成 _p{N}_。
 * 地址里没有 _p0 段时原样返回，交给调用方按封面兜底，不做不可靠的猜测。
 *
 * @param thumbUrl 作品封面缩略图地址
 * @param pageIndex 页序号，0 起
 * @returns 该页缩略图地址；没有封面时为 null
 */
export function derivePixivPageThumbUrl(thumbUrl: string | null, pageIndex: number): string | null {
    if (thumbUrl === null || thumbUrl.length === 0) {
        return null
    }
    if (pageIndex <= 0) {
        return thumbUrl
    }
    // 只替换第一处 _p0 段，且要求后面紧跟分隔符，避免误伤标题里的数字。
    return thumbUrl.replace(/_p0(?=[._])/, '_p' + String(pageIndex))
}

/**
 * 读取作品缓存里的分页原图地址。
 *
 * @param database 应用数据库
 * @param illustId 插画 ID
 * @returns 分页地址数组
 */
function readPageUrls(database: AppDatabase, illustId: string): string[] {
    const row = database
        .prepare('SELECT page_urls_json AS page_urls_json FROM pixiv_illusts WHERE id = ?')
        .get(illustId) as { page_urls_json: string | null } | undefined
    return parseJsonStringArray(row?.page_urls_json ?? null)
}

/**
 * 查询作者汇总列表。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param limit 每页条数；null 表示不分页（导出用）
 * @param view 展示选项；传入 `localUrl` 才能展示已落盘的作者封面
 * @returns 作者分页
 * @throws {AppError} 游标非法时抛出 BAD_REQUEST
 */
function queryAuthors(
    database: AppDatabase,
    query: PixivAuthorsQuery,
    limit: number | null,
    view: PixivTagCoverOptions = {},
): PixivAuthorPage {
    const conditions: string[] = []
    const params: (string | number)[] = []
    if (query.cursor) {
        const decoded = decodeCursor(query.cursor)
        const works = decoded ? Number(decoded.value) : Number.NaN
        if (!decoded || !Number.isInteger(works)) {
            throw new AppError('BAD_REQUEST', '作者游标格式不正确')
        }
        conditions.push('(works < ? OR (works = ? AND user_id < ?))')
        params.push(works, works, decoded.key)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const offset = limit === null ? 0 : (query.offset ?? 0)
    const pagination =
        limit === null
            ? ''
            : `LIMIT ${String(limit + 1)}${offset > 0 ? ` OFFSET ${String(offset)}` : ''}`
    const rows = database
        .prepare(
            `SELECT * FROM (${authorAggregate}) AS authors ${where}
             ORDER BY works DESC, user_id DESC ${pagination}`,
        )
        .all(...params) as unknown as AuthorRow[]
    const page = limit === null ? rows : rows.slice(0, limit)
    const last = page.at(-1)
    // 作者总数直接 COUNT(DISTINCT 作者键)，与聚合口径一致且不受分页影响。
    const totalRow = database
        .prepare(
            `SELECT COUNT(DISTINCT ${authorKeySql('')}) AS total
             FROM pixiv_illusts WHERE user_name <> ''`,
        )
        .get() as { total: number } | undefined
    return {
        total: totalRow?.total ?? 0,
        items: page.map((row) => ({
            // 聚合出的 user_id 就是作者键，只有纯数字键才有在线能力。
            userId: row.user_id,
            online: isOnlineAuthorKey(row.user_id),
            userName: row.user_name,
            avatarUrl: row.avatar_url ?? null,
            avatarLocalUrl:
                row.avatar_local_key !== null && row.avatar_local_key.length > 0
                    ? (view.avatarUrl?.(row.avatar_local_key) ?? null)
                    : null,
            works: row.works,
            localPages: row.local_pages,
            assetCount: row.asset_count,
            coverThumbUrl: authorCoverUrl(row, view),
            coverRemoteUrl: authorRemoteCoverUrl(row),
            complete: isAuthorComplete(row),
        })),
        nextCursor:
            limit !== null && rows.length > limit && last
                ? buildCursor(last.works, last.user_id)
                : null,
    }
}

/**
 * 查询标签汇总列表。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param limit 每页条数；null 表示不分页（导出用）
 * @param view 展示选项；本地图与已落盘推荐图都要靠 `localUrl`/`thumbUrl` 才有值
 * @returns 标签分页
 * @throws {AppError} 游标非法时抛出 BAD_REQUEST
 */
function queryTags(
    database: AppDatabase,
    query: PixivTagsQuery,
    limit: number | null,
    view: PixivTagCoverOptions = {},
): PixivTagPage {
    // 标签名筛选下沉到聚合 CTE 内部，先筛后分页；这里只保留 keyset 条件。
    const pattern = query.search ? `%${escapeLike(query.search)}%` : null
    const conditions: string[] = []
    const params: (string | number)[] = pattern === null ? [] : [pattern]
    if (query.cursor) {
        const decoded = decodeCursor(query.cursor)
        const works = decoded ? Number(decoded.value) : Number.NaN
        if (!decoded || !Number.isInteger(works)) {
            throw new AppError('BAD_REQUEST', '标签游标格式不正确')
        }
        conditions.push('(works < ? OR (works = ? AND tag < ?))')
        params.push(works, works, decoded.key)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const offset = limit === null ? 0 : (query.offset ?? 0)
    const pagination =
        limit === null
            ? ''
            : `LIMIT ${String(limit + 1)}${offset > 0 ? ` OFFSET ${String(offset)}` : ''}`
    const rows = database
        .prepare(
            `SELECT * FROM (${buildTagAggregate(pattern)}) AS tags ${where}
             ORDER BY works DESC, tag DESC ${pagination}`,
        )
        .all(...params) as unknown as TagRow[]
    const page = limit === null ? rows : rows.slice(0, limit)
    const last = page.at(-1)
    // 标签总数直接 COUNT(DISTINCT 标签原文)，与聚合口径一致且不受分页影响。
    const totalRow = database
        .prepare(
            `SELECT COUNT(DISTINCT tag.value) AS total
             FROM pixiv_illusts AS w, json_each(w.tags_json) AS tag
             WHERE tag.value <> ''${pattern === null ? '' : " AND tag.value LIKE ? ESCAPE '\\'"}`,
        )
        .get(...(pattern === null ? [] : [pattern])) as { total: number } | undefined
    return {
        total: totalRow?.total ?? 0,
        items: page.map((row) => {
            const cover = resolveTagCover(row, view)
            return {
                tag: row.tag,
                translatedName: row.translated_name ?? '',
                coverLocalUrl: cover.coverLocalUrl,
                coverRemoteUrl: cover.coverRemoteUrl,
                coverSource: cover.coverSource,
                coverFetchedAt: cover.coverFetchedAt,
                works: row.works,
                localPages: row.local_pages,
                complete: (row.translated_name ?? '').length > 0 || cover.coverRemoteUrl !== null,
            }
        }),
        nextCursor:
            limit !== null && rows.length > limit && last
                ? buildCursor(last.works, last.tag)
                : null,
    }
}

/**
 * 查询 Pixiv 作品列表。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param view 展示选项，用于给封面生成缩略图地址
 * @returns 作品分页
 * @throws {AppError} 游标非法时抛出 BAD_REQUEST
 */
export function listPixivWorks(
    database: AppDatabase,
    query: PixivWorksQuery,
    view: PixivWorkViewOptions = {},
): PixivWorkPage {
    return queryWorks(database, query, query.limit, view)
}

/**
 * 查询 Pixiv 作者列表。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param view 展示选项，用于把已落盘的作者封面转成签名地址
 * @returns 作者分页
 * @throws {AppError} 游标非法时抛出 BAD_REQUEST
 */
export function listPixivAuthors(
    database: AppDatabase,
    query: PixivAuthorsQuery,
    view: PixivTagCoverOptions = {},
): PixivAuthorPage {
    return queryAuthors(database, query, query.limit, view)
}

/**
 * 查询 Pixiv 标签列表。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param view 展示选项，用于标签代表图的三级回退
 * @returns 标签分页
 * @throws {AppError} 游标非法时抛出 BAD_REQUEST
 */
export function listPixivTags(
    database: AppDatabase,
    query: PixivTagsQuery,
    view: PixivTagCoverOptions = {},
): PixivTagPage {
    return queryTags(database, query, query.limit, view)
}

/** 未关联作品的聚合缓存：整表扫文件名较贵，首页与任务事件都会读它。 */
const unlinkedWorkCache = new WeakMap<AppDatabase, { at: number; count: number }>()

/**
 * 统计相册里「能解析出作品号、但还没有关联」的作品数。
 *
 * 这批作品在 `pixiv_illusts` 里可能没有行，也可能只有元数据；它们同样是相册内容，
 * 必须算进首页「全部」的分母，否则会出现「本地 29073 / 全部 29079」这种假满额的显示。
 * 文件名解析走 `parsePixivFilename`，与同步队列同一套规则；结果按 30 秒缓存，
 * 避免首页每次刷新都扫一遍三十多万个文件名。
 *
 * @param database 应用数据库
 * @param now 当前时间戳（毫秒）
 * @returns 尚未关联的作品数
 */
function countUnlinkedWorks(database: AppDatabase, now: number): number {
    const cached = unlinkedWorkCache.get(database)
    if (cached && now - cached.at < UNLINKED_WORK_CACHE_MS) {
        return cached.count
    }
    const rows = database
        .prepare(
            `SELECT a.filename AS filename
                 FROM assets AS a
                 WHERE a.deleted_at IS NULL
                   AND ${PIXIV_ASSET_FILENAME}
                   AND NOT EXISTS (
                       SELECT 1 FROM pixiv_links AS link
                       WHERE link.album_id = a.album_id AND link.asset_seq = a.seq
                   )`,
        )
        .all() as unknown as { filename: string }[]
    const ids = new Set<string>()
    for (const row of rows) {
        const parsed = parsePixivFilename(row.filename)
        if (parsed) {
            ids.add(parsed.illustId)
        }
    }
    let count = ids.size
    if (count > 0) {
        const list = [...ids]
        const known = new Set<string>()
        for (let start = 0; start < list.length; start += UNLINKED_WORK_QUERY_CHUNK) {
            const chunk = list.slice(start, start + UNLINKED_WORK_QUERY_CHUNK)
            const placeholders = chunk.map(() => '?').join(', ')
            const found = database
                .prepare(`SELECT id FROM pixiv_illusts WHERE id IN (${placeholders})`)
                .all(...chunk) as unknown as { id: string }[]
            for (const row of found) {
                known.add(row.id)
            }
        }
        count = Math.max(0, ids.size - known.size)
    }
    unlinkedWorkCache.set(database, { at: now, count })
    return count
}

/**
 * 读取 Pixiv 总览计数。
 *
 * 作品按整表行数统计，本地口径只累加 `has_local_ever`；作者按作者键去重、
 * 标签按 `json_each` 的原文去重，本地口径同样只保留 `has_local_ever = 1` 的行。
 * 不复用列表查询拼计数，避免分页与排序影响“全部”口径。
 *
 * @param database 应用数据库
 * @param now 当前时间戳（毫秒），用于未关联作品计数的缓存判定
 * @returns 作品、图片、作者与标签的本地/全部计数
 * @throws {Error} 数据库查询失败时抛出
 */
export function readPixivOverview(database: AppDatabase, now = Date.now()): PixivOverview {
    const works = database
        .prepare(
            `SELECT COUNT(*) AS total,
                    COALESCE(SUM(has_local_ever), 0) AS local
             FROM pixiv_illusts`,
        )
        .get() as { total: number; local: number } | undefined
    const images = database
        .prepare(
            `SELECT COUNT(*) AS total,
                    COALESCE(SUM(
                        CASE WHEN EXISTS (
                            SELECT 1 FROM pixiv_links AS link
                            WHERE link.album_id = assets.album_id
                              AND link.asset_seq = assets.seq
                        ) THEN 1 ELSE 0 END
                    ), 0) AS local
             FROM assets
             WHERE deleted_at IS NULL
               AND ${PIXIV_ASSET_FILENAME}`,
        )
        .get() as { total: number; local: number } | undefined
    const authors = database
        .prepare(
            `SELECT COUNT(DISTINCT ${authorKeySql('')}) AS total,
                    COUNT(DISTINCT CASE WHEN has_local_ever = 1
                        THEN ${authorKeySql('')} END) AS local
             FROM pixiv_illusts
             WHERE user_name <> ''`,
        )
        .get() as { total: number; local: number } | undefined
    const tags = database
        .prepare(
            `SELECT COUNT(DISTINCT tag.value) AS total,
                    COUNT(DISTINCT CASE WHEN w.has_local_ever = 1
                        THEN tag.value END) AS local
             FROM pixiv_illusts AS w, json_each(w.tags_json) AS tag
             WHERE tag.value <> ''`,
        )
        .get() as { total: number; local: number } | undefined
    const cachedWorks = works?.total ?? 0
    const linkedWorks = works?.local ?? 0
    return {
        // 相册里还没关联的作品也要算进分母，否则「本地/全部」永远接近 100%。
        works: {
            local: linkedWorks,
            total: cachedWorks + countUnlinkedWorks(database, now),
        },
        images: { local: images?.local ?? 0, total: images?.total ?? 0 },
        authors: { local: authors?.local ?? 0, total: authors?.total ?? 0 },
        tags: { local: tags?.local ?? 0, total: tags?.total ?? 0 },
    }
}

/**
 * 按需补全标签推荐图：搜索首条方图，落盘并写回 `cover_local_key`。
 *
 * 只在调用方显式要求时联网，列表查询本身永远不抓图。每个标签一次
 * `/v1/search/illust`（sort=date_desc、offset=0），取第一条带方图的搜索结果；
 * 7 天内抓过的标签（`cover_fetched_at` 在窗口内）直接跳过，避免滚动反复烧配额。
 * 落盘失败不影响上游地址的写入：地址仍可作为 remote 回退。
 *
 * @param options 补全选项
 * @returns 抓取、跳过与失败计数
 * @throws {Error} 未提供 `onError` 且某个标签失败时抛出（已成功的标签保持写入）
 */
export async function refreshTagCovers(
    options: RefreshTagCoversOptions,
): Promise<RefreshTagCoversResult> {
    const now = options.now?.() ?? Date.now()
    const freshMs = options.freshMs ?? TAG_COVER_FRESH_MS
    const unique = [...new Set(options.tags.filter((tag) => tag.length > 0))].slice(
        0,
        TAG_COVER_BATCH_LIMIT,
    )
    let fetched = 0
    let skipped = 0
    let failed = 0
    for (const tag of unique) {
        const row = options.database
            .prepare('SELECT cover_fetched_at AS cover_fetched_at FROM pixiv_tags WHERE tag = ?')
            .get(tag) as { cover_fetched_at: number } | undefined
        const fetchedAt = row?.cover_fetched_at ?? 0
        if (fetchedAt > 0 && now - fetchedAt < freshMs) {
            skipped += 1
            continue
        }
        try {
            const page = await options.client.searchIllust({
                word: tag,
                offset: 0,
                limit: TAG_COVER_SEARCH_LIMIT,
                order: 'date_desc',
            })
            const remote =
                page.illusts.find(
                    (illust) => illust.thumbUrl !== null && illust.thumbUrl.length > 0,
                )?.thumbUrl ?? null
            let localKey: string | null = null
            if (remote !== null && options.cache) {
                try {
                    const entry = await options.cache.ensure({ partition: 'cover', url: remote })
                    localKey = entry.cacheKey
                } catch {
                    // 落盘失败保留上游地址，列表仍可走代理展示。
                    localKey = null
                }
            }
            options.database
                .prepare(
                    `INSERT INTO pixiv_tags (tag, cover_url, cover_local_key, cover_fetched_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(tag) DO UPDATE SET
                        cover_url = COALESCE(excluded.cover_url, pixiv_tags.cover_url),
                        cover_local_key = COALESCE(
                            excluded.cover_local_key, pixiv_tags.cover_local_key
                        ),
                        cover_fetched_at = excluded.cover_fetched_at`,
                )
                .run(tag, remote, localKey, now)
            fetched += 1
        } catch (error) {
            failed += 1
            if (!options.onError) {
                throw error
            }
            options.onError(tag, error)
        }
    }
    return { fetched, skipped, failed }
}

/**
 * 收集本地全部 Pixiv 数据，供导出使用。
 *
 * @param database 应用数据库
 * @returns 作品、作者、标签与全量关联
 */
export function collectPixivExport(database: AppDatabase): PixivExportSnapshot {
    const works = queryWorks(
        database,
        { limit: 60, sort: 'updated', direction: 'desc' } as PixivWorksQuery,
        null,
        // 导出是全量备份：分级过滤只影响浏览，不裁剪导出内容。
        { allowR18: true },
    ).items
    const detailed = works.map((work) => {
        const detail = readPixivWorkDetail(database, work.illustId)
        return detail ?? { ...work, pages: [] }
    })
    const authors = queryAuthors(database, { limit: 60 } as PixivAuthorsQuery, null).items
    const tags = queryTags(database, { limit: 60 } as PixivTagsQuery, null).items
    const links = database
        .prepare(
            `SELECT album_id, asset_seq, illust_id, page_index FROM pixiv_links
             ORDER BY album_id ASC, asset_seq ASC`,
        )
        .all() as unknown as {
        album_id: string
        asset_seq: number
        illust_id: string
        page_index: number
    }[]
    return {
        works: detailed,
        authors,
        tags,
        links: links.map((row) => ({
            albumId: row.album_id,
            seq: row.asset_seq,
            illustId: row.illust_id,
            pageIndex: row.page_index,
        })),
    }
}
