import { escapeLike } from '../../data/util'
import { AppError } from '../../../renderer/contracts'
import type {
    PixivAuthorPage,
    PixivAuthorsQuery,
    PixivOverview,
    PixivTagIcon,
    PixivTagCoverSource,
    PixivTagPage,
    PixivTagsQuery,
    PixivWorkDetail,
    PixivWorkPage,
    PixivWorkSummary,
    PixivWorksQuery,
} from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { fromUnixSeconds, toUnixSeconds } from '../../data/util/time'
import { authorKeyFilter, authorKeySql, isOnlineAuthorKey } from './author-key'
import { cachedAggregate } from './query-version'
import { localIllustIds, localPagesOf, localPageCount, type LocalPageMatch } from './local-match'
import type { PixivTagDetailInfo } from './client'
import type { PixivImageCache, PixivImageFetchPriority } from './image-cache'
import { pixivImageCacheKey } from './image-key'
import { fixedInPlaceholders, paddedIdChunks } from './sql-chunk'

/**
 * 推导远程图片地址在新版图片缓存里的键；无地址或地址不合法时返回 null。
 *
 * @param url 远程图片地址
 * @returns 缓存键或 null
 */
export function cacheKeyOfUrl(url: string | null): string | null {
    if (url === null || url.length === 0) {
        return null
    }
    try {
        return pixivImageCacheKey(new URL(url).toString())
    } catch {
        return null
    }
}

/** 固定块大小的 `IN` 占位符：所有批量读取共用同一条预编译 SQL，不随尾块大小膨胀。 */
const fixedInClause = fixedInPlaceholders()

/** 作品标签批量查询：SQL 文本恒定，命中连接级预编译缓存。 */
const workTagsSql = `SELECT it.illust_id AS illust_id, t.tag AS tag,
        t.translated_name AS translated_name
 FROM main.pixiv_illust_tags AS it
 JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = it.pixiv_tag_id
 WHERE it.illust_id IN (${fixedInClause})
 ORDER BY it.illust_id ASC, it.position ASC`

/** 按作品 ID 批量取作者键的 SQL：SQL 文本恒定。 */
const workAuthorKeysSql = `SELECT illust_id, user_id, user_name FROM main.pixiv_illusts
 WHERE illust_id IN (${fixedInClause})`

/** 按作品 ID 批量取原文标签的 SQL：SQL 文本恒定。 */
const workIllustTagsSql = `SELECT DISTINCT it.illust_id AS illust_id, t.tag AS tag
 FROM main.pixiv_illust_tags AS it
 JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = it.pixiv_tag_id
 WHERE it.illust_id IN (${fixedInClause})`

/** 判断作品是否存在资料行的 SQL：SQL 文本恒定。 */
const knownWorksSql = `SELECT illust_id FROM main.pixiv_illusts WHERE illust_id IN (${fixedInClause})`

/** 标签图标批量查询：SQL 文本恒定。 */
const tagIconsSql = `SELECT tag, cover_local_key, cover_url, cover_fetched_at, cover_source
 FROM pixiv_tags WHERE tag IN (${fixedInClause})`

/** 详情缓存条数上限：足够覆盖来回切换的查看器/抽屉，又不至于长期占满内存。 */
const WORK_DETAIL_CACHE_ENTRIES = 128

/** 总览计数 SQL：作品缓存整表行数。 */
const overviewWorksSql = 'SELECT COUNT(*) AS total FROM main.pixiv_illusts'

/** 总览计数 SQL：作者去重数。 */
const overviewAuthorsSql = `SELECT COUNT(DISTINCT ${authorKeySql('')}) AS total
 FROM main.pixiv_illusts
 WHERE user_name <> ''`

/** 总览计数 SQL：标签去重数；直接查规范化关系表，避免逐行展开计算视图的 tags_json。 */
const overviewTagsSql = `SELECT COUNT(DISTINCT t.tag) AS total
 FROM main.pixiv_illust_tags AS it
 JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = it.pixiv_tag_id
 WHERE t.tag <> ''`

/** 单页本地映射的来源行。 */
interface WorkLinkRow {
    /** 相册 ID */
    readonly album_id: number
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
    readonly first_album_id: number | null
    /** 第一条关联资产的序号 */
    readonly first_seq: number | null
    /** 第一条关联资产的原图宽度；用于瀑布流按真实比例排版 */
    readonly first_width: number | null
    /** 第一条关联资产的原图高度 */
    readonly first_height: number | null
}

/** 作品标签：按上游顺序排列的原文与译名。 */
interface WorkTags {
    /** 原文标签 */
    readonly tags: readonly string[]
    /** 译名标签；没有译名时回退原文 */
    readonly translatedTags: readonly string[]
}

/** 作品基础查询行与关联统计的合并结果。 */
interface WorkCoreRow extends WorkBaseRow, Omit<WorkStatsRow, 'illust_id'> {}

/** 作品汇总查询行：基础列 + 关联统计 + 标签。 */
interface WorkRow extends WorkCoreRow, WorkTags {}

/** 无标签作品的空标签集合。 */
const EMPTY_WORK_TAGS: WorkTags = { tags: [], translatedTags: [] }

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
    /** 标签详情图标已落盘键；没有时为 null */
    readonly cover_local_key: string | null
    /** 标签详情图标原始地址（pixpedia.image）；没有时为 null */
    readonly cover_url: string | null
    /** 图标抓取时间戳；0 表示从未用标签详情接口抓取 */
    readonly cover_fetched_at: number | null
    /** 图标来源标记；只有 pixpedia 才是有效的标签详情图标 */
    readonly cover_source: string | null
}

/** 作品列表与详情的展示选项。 */
export interface PixivWorkViewOptions {
    /** 是否允许 R-18 / R-18G 作品；默认 false，列表按 x_restrict 过滤 */
    readonly allowR18?: boolean
    /**
     * 为本地资产生成缩略图签名地址。
     *
     * 省略时封面一律为 null：查询层不持有媒体签名密钥，也不应该联网取 Pixiv 原图。
     */
    readonly thumbUrl?: (albumId: number, seq: number) => string | null
}

/**
 * 作者与标签资料图片的展示选项。
 *
 * 地址来源全部由调用方注入：查询层既不持有签名密钥，也不联网抓图。
 */
export interface PixivTagCoverOptions {
    /**
     * 把已落盘的缓存键转成可直接放进图片地址的签名地址（`pxcache://`）。
     *
     * 省略时已落盘的标签图标与作者封面都无法展示，只剩占位或上游地址。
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
     * 目前只用于作者详情在缺少作者封面时的本地作品缩略图回退。
     */
    readonly thumbUrl?: (albumId: number, seq: number) => string | null
}

/**
 * 标签图标（Pixiv 标签详情图中的 pixpedia 图标）的批量补全选项。
 *
 * 与 {@link PixivTagSummary} 的分工：列表只读本地已有结果，抓取由此处的显式调用触发，
 * 避免列表查询隐式联网。
 */
export interface RefreshTagCoversOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 待补全的标签原文；去重后按顺序处理，每批最多 20 个 */
    readonly tags: readonly string[]
    /** Pixiv 客户端，只用标签详情接口 */
    readonly client: {
        /**
         * 读取标签详情（含图标、摘要与读法）。
         *
         * @param word 标签原文
         * @returns 标签详情
         */
        tagDetail(word: string): Promise<PixivTagDetailInfo>
    }
    /** 图片缓存；省略时只记录上游地址，不落盘 */
    readonly cache?: PixivImageCache
    /** 标签图标新鲜窗口（毫秒），默认 7 天 */
    readonly freshMs?: number
    /** 为 true 时忽略新鲜窗口强制重新抓取 */
    readonly refresh?: boolean
    /** 下载图标时的调度优先级；后台补图传 background，避免抢列表缩略图的下载槽 */
    readonly priority?: PixivImageFetchPriority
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

/** 标签图标补全结果。 */
export interface RefreshTagCoversResult {
    /** 本次真正回源标签详情接口并写回的标签数（含上游没有图的情况） */
    readonly fetched: number
    /** 因 7 天内已用标签详情接口抓过而跳过的标签数 */
    readonly skipped: number
    /** 请求失败（网络、限流、响应异常）的标签数 */
    readonly failed: number
}

/** 标签图标解析所需的资料列（标签汇总行与标签详情查询共用）。 */
export interface TagIconRow {
    /** 图标已落盘键；没有时为 null */
    readonly cover_local_key: string | null
    /** 图标 URL 在图片缓存索引里的键；旧数据未回写 cover_local_key 时兜底 */
    readonly cover_cache_key?: string | null
    /** 标签详情图标原始地址（pixpedia.image）；没有时为 null */
    readonly cover_url: string | null
    /** 图标抓取时间戳（Unix 秒）；0 表示从未用标签详情接口抓取 */
    readonly cover_fetched_at: number | null
    /** 图标来源标记；只有 pixpedia 才是有效的标签详情图标 */
    readonly cover_source: string | null
}

/** 标签图标解析结果。 */
export interface ResolvedTagIcon {
    /** 已落盘图标的签名地址 */
    readonly coverLocalUrl: string | null
    /** 图标原始地址（pximg），渲染层经 /pixiv/image 代理 */
    readonly coverRemoteUrl: string | null
    /** 展示来源：local 已落盘 / remote 上游地址 / placeholder 占位 */
    readonly coverSource: PixivTagCoverSource
    /** 图标抓取时间戳（毫秒）；0 表示从未用标签详情接口抓取 */
    readonly coverFetchedAt: number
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
    w.illust_id AS id, w.title AS title, w.user_name AS user_name, w.user_id AS user_id,
    w.page_count AS page_count,
    CASE WHEN w.illust_type = 'ugoira' THEN 1 ELSE 0 END AS is_ugoira,
    w.status AS status, w.fetched_at AS fetched_at, w.thumb_url AS thumb_url,
    w.illust_type AS illust_type,
    CASE WHEN w.create_date IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%SZ', w.create_date, 'unixepoch') END AS create_date,
    w.x_restrict AS x_restrict,
    w.sanity_level AS sanity_level, w.stats_json AS stats_json,
    w.series_id AS series_id, w.series_title AS series_title, w.series_order AS series_order,
    w.description AS description, w.width AS width, w.height AS height,
    w.origin AS origin, w.has_local_ever AS has_local_ever`

/**
 * 批量读取一批作品的本地命中统计。
 *
 * 0.4.0 不再保存相册到作品的持久关联：按文件名解析出的内存索引即本地页来源，
 * 不再读取任何 pixiv_links 表或临时镜像。
 *
 * @param database 应用数据库
 * @param illustIds 作品 ID 列表
 * @returns 插画 ID 到统计行的映射；没有本地命中的作品不会出现在结果里
 */
function readWorkStats(
    database: AppDatabase,
    illustIds: readonly string[],
): Map<string, WorkStatsRow> {
    const stats = new Map<string, WorkStatsRow>()
    for (const illustId of illustIds) {
        const pages = localPagesOf(database, illustId)
        if (pages.size === 0) {
            continue
        }
        // 同一作品的多分P合并成一张卡：缩略图优先取第 1 页（P0），
        // 缺 P0 时取本地页序最小的分P；只有同页多份时再按相册/序号稳定决胜。
        let first: LocalPageMatch | undefined
        let firstPage = Number.POSITIVE_INFINITY
        for (const [pageIndex, match] of pages) {
            const earlierPage = pageIndex < firstPage
            const samePageEarlier =
                pageIndex === firstPage &&
                first !== undefined &&
                (match.albumId < first.albumId ||
                    (match.albumId === first.albumId && match.seq < first.seq))
            if (first === undefined || earlierPage || samePageEarlier) {
                first = match
                firstPage = pageIndex
            }
        }
        stats.set(illustId, {
            illust_id: illustId,
            local_pages: pages.size,
            asset_count: pages.size,
            first_album_id: first?.albumId ?? null,
            first_seq: first?.seq ?? null,
            first_width: first?.width ?? null,
            first_height: first?.height ?? null,
        })
    }
    return stats
}

/**
 * 批量读取一批作品的标签（原文与译名）。
 *
 * 只对本页作品按规范化关联表批量查询，替代逐行聚合 JSON 的视图列：
 * 大库下列表与聚合查询不再为每一行展开全部标签。
 *
 * @param database 应用数据库
 * @param illustIds 作品 ID 列表
 * @returns 作品 ID 到标签集合的映射；没有标签的作品不会出现在结果里
 */
function readWorkTags(database: AppDatabase, illustIds: readonly string[]): Map<string, WorkTags> {
    const result = new Map<string, { tags: string[]; translatedTags: string[] }>()
    if (illustIds.length === 0) {
        return result
    }
    const statement = database.prepare(workTagsSql)
    for (const chunk of paddedIdChunks(illustIds)) {
        const rows = statement.all(...chunk) as {
            illust_id: string
            tag: string
            translated_name: string | null
        }[]
        for (const row of rows) {
            let entry = result.get(row.illust_id)
            if (entry === undefined) {
                entry = { tags: [], translatedTags: [] }
                result.set(row.illust_id, entry)
            }
            const tag = String(row.tag ?? '')
            const translated = row.translated_name ?? ''
            entry.tags.push(tag)
            entry.translatedTags.push(translated.length > 0 ? translated : tag)
        }
    }
    return result
}

/**
 * 把基础行与关联统计合并成完整查询行。
 *
 * @param row 基础行
 * @param stats 该作品的统计；没有关联资产时为空
 * @returns 完整查询行
 */
function mergeWorkStats(row: WorkBaseRow, stats: WorkStatsRow | undefined): WorkCoreRow {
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

/** 标签图标的新鲜窗口：7 天内用标签详情接口抓过的不再回源。 */
const TAG_COVER_FRESH_MS = 7 * 24 * 60 * 60 * 1000

/** 单次补全最多处理的标签数，避免一次滚动触发上百次串行请求。 */
const TAG_COVER_BATCH_LIMIT = 20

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
    SELECT illust_id AS id, user_name, thumb_url, fetched_at,
           ${authorKeySql('')} AS author_key
    FROM main.pixiv_illusts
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
)
SELECT base.user_id AS user_id, base.user_name AS user_name, base.works AS works,
       0 AS local_pages, 0 AS asset_count,
       base.cover_thumb_url AS cover_thumb_url,
       profile.cover_local_key AS cover_local_key,
       profile.cover_url AS cover_url,
       profile.avatar_url AS avatar_url,
       COALESCE(profile.fetched_at, 0) AS profile_fetched_at,
       profile.user_id AS profile_id
FROM base
LEFT JOIN main.pixiv_authors AS profile ON profile.user_id = base.user_id`

/**
 * 构造标签汇总查询。
 *
 * 先把「每个标签的作品数」「每个标签的本地页数」各自算完再连接；旧实现把后一项
 * 写成按标签的相关子查询，逐标签重扫全部关联，复杂度是 标签数 × 关联数。
 * 标签图标统一来自 Pixiv 标签详情接口：只读 `pixiv_tags` 里带 `pixpedia` 来源标记的
 * 图标与缓存键，未补全或旧来源的数据在映射阶段按占位处理。
 *
 * @param search LIKE 模式；null 表示不按标签名筛选
 * @returns 汇总 SQL
 */
function buildTagAggregate(search: string | null): string {
    // 标签名筛选放进聚合 CTE 内部，先筛后分页；不再截断标签词表，稀有标签也能翻到。
    const filter = search === null ? '' : ` AND t.tag LIKE ? ESCAPE '\\'`
    // 先去重 (作品, 标签) 对再按整数标签 ID 分组计数：与 COUNT(DISTINCT illust_id) 口径相同，
    // 但避免逐标签维护去重临时表，4.9 万作品 / 33 万关联下从约 650ms 降到约 200ms。
    return `WITH distinct_links AS (
    SELECT DISTINCT illust_id, pixiv_tag_id FROM main.pixiv_illust_tags
), counts AS (
    SELECT it.pixiv_tag_id AS tag_id, COUNT(*) AS works
    FROM distinct_links AS it
    GROUP BY it.pixiv_tag_id
)
SELECT t.tag AS tag, counts.works AS works,
       0 AS local_pages,
       COALESCE(t.translated_name, '') AS translated_name,
       t.cover_local_key AS cover_local_key,
       t.cover_url AS cover_url,
       t.cover_fetched_at AS cover_fetched_at,
       t.cover_source AS cover_source
FROM counts
JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = counts.tag_id
WHERE t.tag <> ''${filter}`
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
        tags: [...row.tags],
        translatedTags: [...row.translatedTags],
        isUgoira: row.is_ugoira === 1,
        status: row.status === 'missing' ? 'missing' : 'ok',
        fetchedAt: fromUnixSeconds(row.fetched_at),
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
 * 计算作者封面的上游地址：资料封面 → 作品方形缩略图 → 头像。
 *
 * 这个地址永远不经本地签名，渲染层拿到后按 /pixiv/image 代理；
 * 与本地签名封面成对返回，本地封面 404 时可以无缝回退。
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
 * 解析标签详情图标：已落盘图标 → 图标原始地址 → 占位。
 *
 * 只认 `cover_source = 'pixpedia'` 的记录：旧版本用搜索首图或本地最新资产
 * 充当标签代表图的数据不再展示，必须由标签详情接口重新抓取。
 * 已落盘图标转成签名地址并同时返回上游地址作 404 兜底；没有落盘时直接回上游地址；
 * 都没有就是占位，这时前端只画占位图标，不请求任何图片。
 *
 * @param row 标签图标资料列
 * @param view 资料图片的展示选项
 * @returns 图标地址、来源与抓取时间
 */
export function resolveTagIcon(row: TagIconRow, view: PixivTagCoverOptions = {}): ResolvedTagIcon {
    if (row.cover_source !== 'pixpedia') {
        return {
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
        }
    }
    const coverFetchedAt = fromUnixSeconds(row.cover_fetched_at ?? 0)
    const hasRemote = row.cover_url !== null && row.cover_url.length > 0
    const localKey =
        row.cover_cache_key !== undefined &&
        row.cover_cache_key !== null &&
        row.cover_cache_key.length > 0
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
    let tagMissing = false
    if (query.tag) {
        // 先按唯一索引把标签名解析成整数 ID，再走 pixiv_tag_id 索引的半连接。
        // 旧写法把标签名条件放在相关子查询里，SQLite 会对每个作品重扫该标签的全部关联，
        // 5 万作品 / 34 万关联下实测超过 180 秒并直接卡死主进程。
        const tagRow = database
            .prepare('SELECT pixiv_tag_id FROM main.pixiv_tags WHERE tag = ?')
            .get(query.tag) as { pixiv_tag_id: number } | undefined
        if (tagRow === undefined) {
            tagMissing = true
        } else {
            conditions.push(
                `w.illust_id IN (
                    SELECT illust_id FROM main.pixiv_illust_tags WHERE pixiv_tag_id = ?
                )`,
            )
            params.push(Number(tagRow.pixiv_tag_id))
        }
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
            `(${orderColumn} ${operator} ? OR (${orderColumn} = ? AND w.illust_id ${operator} ?))`,
        )
        params.push(value as string | number, value as string | number, decoded.key)
    }
    if (tagMissing) {
        return { items: [], nextCursor: null, total: 0 }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const offset = query.offset ?? 0
    const pagination =
        limit === null
            ? ''
            : `LIMIT ${String(limit + 1)}${offset > 0 ? ` OFFSET ${String(offset)}` : ''}`
    // 条件索引化：没有统计信息时 SQLite 会误判 x_restrict = 0 的选择率，退化成
    // “走默认索引再临时排序/过滤”。按排序键或等值过滤显式指定最贴合的有序索引：
    // 标题/页数排序 → 排序键索引；系列 → (series_id, fetched_at, illust_id)；
    // 数字作者 → (user_id, fetched_at, illust_id)；仅本地 → has_local_ever 部分索引。
    // 标签筛选仍交给规划器走半连接 + 覆盖索引。
    const sortIndex =
        sort === 'title'
            ? view.allowR18 === true
                ? 'pixiv_illusts_title_idx'
                : 'pixiv_illusts_visible_title_idx'
            : sort === 'pages'
              ? view.allowR18 === true
                  ? 'pixiv_illusts_page_count_idx'
                  : 'pixiv_illusts_visible_pages_idx'
              : null
    const filterIndex = query.seriesId
        ? 'pixiv_illusts_series_fetched_idx'
        : query.authorId && isOnlineAuthorKey(query.authorId)
          ? 'pixiv_illusts_user_fetched_idx'
          : query.localOnly === true
            ? 'pixiv_illusts_local_fetched_idx'
            : null
    const forcedIndex = sortIndex ?? filterIndex
    const fromClause =
        forcedIndex === null
            ? 'FROM main.pixiv_illusts AS w'
            : `FROM main.pixiv_illusts AS w INDEXED BY ${forcedIndex}`
    // 第一段：只查 pixiv_illusts 本表，不带任何关联统计子查询。
    const rows = database
        .prepare(
            `${workColumns} ${fromClause} ${where} ORDER BY ${orderColumn} ${direction === 'desc' ? 'DESC' : 'ASC'}, w.illust_id ${direction === 'desc' ? 'DESC' : 'ASC'} ${pagination}`,
        )
        .all(...params) as unknown as WorkBaseRow[]
    const page = limit === null ? rows : rows.slice(0, limit)
    // 总数与列表共用同一份筛选谓词（不含游标），避免筛选条件在两处漂移；
    // 结果是整表 COUNT（带 LIKE 搜索时尤其贵），按写入代次缓存，翻页不再重算。
    const filterWhere = filterConditions.length > 0 ? `WHERE ${filterConditions.join(' AND ')}` : ''
    const total = cachedAggregate(
        database,
        `works-total|${filterWhere}|${JSON.stringify(filterParams)}`,
        () => {
            const totalRow = database
                .prepare(`SELECT COUNT(*) AS total FROM main.pixiv_illusts AS w ${filterWhere}`)
                .get(...filterParams) as { total: number } | undefined
            return totalRow?.total ?? 0
        },
    )
    // 第二段：只对本页作品做一次批量聚合，再按插画 ID 合并。
    const stats = readWorkStats(
        database,
        page.map((row) => row.id),
    )
    const tags = readWorkTags(
        database,
        page.map((row) => row.id),
    )
    const merged = page.map((row) => ({
        ...mergeWorkStats(row, stats.get(row.id)),
        ...(tags.get(row.id) ?? EMPTY_WORK_TAGS),
    }))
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
        total,
    }
}

/** 作品详情的纯数据主体：不含依赖签名器的缩略图地址，可跨请求缓存。 */
interface WorkDetailCore {
    /** 合并统计与标签后的作品行 */
    readonly row: WorkRow
    /** 本地页映射，按页序号升序 */
    readonly links: readonly WorkLinkRow[]
    /** 分页原图地址 */
    readonly pageUrls: readonly string[]
}

/**
 * 读取作品详情的纯数据主体，按写入代次缓存。
 *
 * 详情抽屉与查看器会反复读取同一件作品；缓存行、本地页与分页地址，
 * 每次请求只按当前展示选项重新拼装签名地址。
 *
 * @param database 应用数据库
 * @param illustId 插画 ID
 * @returns 详情主体；本地没有该作品时为 null
 */
function readWorkDetailCore(database: AppDatabase, illustId: string): WorkDetailCore | null {
    return cachedAggregate(
        database,
        `work-detail|${illustId}`,
        () => {
            const base = database
                .prepare(`${workColumns} FROM main.pixiv_illusts AS w WHERE w.illust_id = ?`)
                .get(illustId) as WorkBaseRow | undefined
            if (!base) {
                return null
            }
            const row: WorkRow = {
                ...mergeWorkStats(base, readWorkStats(database, [illustId]).get(illustId)),
                ...(readWorkTags(database, [illustId]).get(illustId) ?? EMPTY_WORK_TAGS),
            }
            const links: WorkLinkRow[] = [...localPagesOf(database, illustId).entries()]
                .sort(([left], [right]) => left - right)
                .map(([pageIndex, match]) => ({
                    album_id: match.albumId,
                    asset_seq: match.seq,
                    page_index: pageIndex,
                    global_id: `${String(match.albumId)}:${String(match.seq)}`,
                }))
            return { row, links, pageUrls: readPageUrls(database, illustId) }
        },
        { maxEntries: WORK_DETAIL_CACHE_ENTRIES },
    )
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
    const core = readWorkDetailCore(database, illustId)
    if (!core) {
        return null
    }
    const { row, links, pageUrls } = core
    const summary = toWorkSummary(row, view)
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
function derivePixivPageThumbUrl(thumbUrl: string | null, pageIndex: number): string | null {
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
    const rows = database
        .prepare(
            `SELECT url FROM main.pixiv_illust_pages
             WHERE illust_id = ? ORDER BY page_index ASC`,
        )
        .all(illustId) as { url: string }[]
    return rows.map((row) => String(row.url))
}

/**
 * 按作者汇总本地命中页数：直接遍历文件名匹配索引，不再查 pixiv_links。
 *
 * @param database 应用数据库
 * @returns 作者键 → 本地页数与资产数
 */
function localStatsByAuthor(
    database: AppDatabase,
): Map<string, { local_pages: number; asset_count: number }> {
    return cachedAggregate(database, 'local-author-stats', () => {
        const stats = new Map<string, { local_pages: number; asset_count: number }>()
        const ids = [...localIllustIds(database)]
        if (ids.length === 0) {
            return stats
        }
        const statement = database.prepare(workAuthorKeysSql)
        for (const chunk of paddedIdChunks(ids)) {
            const rows = statement.all(...chunk) as unknown as {
                illust_id: string
                user_id: string | null
                user_name: string
            }[]
            for (const row of rows) {
                const pageCount = localPagesOf(database, row.illust_id).size
                if (pageCount === 0) {
                    continue
                }
                const authorKey =
                    row.user_id !== null && row.user_id !== ''
                        ? row.user_id
                        : 'name:' + row.user_name
                const entry = stats.get(authorKey) ?? { local_pages: 0, asset_count: 0 }
                entry.local_pages += pageCount
                entry.asset_count += pageCount
                stats.set(authorKey, entry)
            }
        }
        return stats
    })
}

/**
 * 按标签汇总本地命中页数：本地作品命中页数累加到其所有原文标签上。
 *
 * @param database 应用数据库
 * @returns 标签 → 本地页数
 */
function localPagesByTag(database: AppDatabase): Map<string, number> {
    return cachedAggregate(database, 'local-tag-stats', () => {
        const stats = new Map<string, number>()
        const ids = [...localIllustIds(database)]
        if (ids.length === 0) {
            return stats
        }
        // 同一作品会命中多个标签，页数只算一次再累加，避免逐 (作品, 标签) 重复查索引。
        const pageCountByIllust = new Map<string, number>()
        const statement = database.prepare(workIllustTagsSql)
        for (const chunk of paddedIdChunks(ids)) {
            const rows = statement.all(...chunk) as unknown as { illust_id: string; tag: string }[]
            for (const row of rows) {
                let pageCount = pageCountByIllust.get(row.illust_id)
                if (pageCount === undefined) {
                    pageCount = localPagesOf(database, row.illust_id).size
                    pageCountByIllust.set(row.illust_id, pageCount)
                }
                if (pageCount === 0) {
                    continue
                }
                stats.set(row.tag, (stats.get(row.tag) ?? 0) + pageCount)
            }
        }
        return stats
    })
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
/** 作者列表查询的纯数据结果：不含媒体签名地址，可跨线程传输。 */
export interface PixivAuthorQueryItem {
    readonly userId: string
    readonly online: boolean
    readonly userName: string
    readonly avatarUrl: string | null
    readonly avatarCacheKey: string | null
    readonly works: number
    readonly localPages: number
    readonly assetCount: number
    readonly coverLocalKey: string | null
    readonly coverRemoteUrl: string | null
    readonly complete: boolean
}

/** 作者列表查询分页。 */
export interface PixivAuthorQueryPage {
    readonly items: PixivAuthorQueryItem[]
    readonly nextCursor: string | null
    readonly total: number
}

/**
 * 查询作者汇总列表（纯数据，不含签名地址）。
 *
 * @param database Pixiv 资料库
 * @param query 查询条件
 * @param limit 每页条数；null 表示不分页
 * @returns 纯数据作者分页
 */
export function queryPixivAuthorsRaw(
    database: AppDatabase,
    query: PixivAuthorsQuery,
    limit: number | null,
): PixivAuthorQueryPage {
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
    // 作者聚合包含窗口函数与关联统计：按写入代次缓存整页原始行与总数。
    const cached = cachedAggregate(
        database,
        `authors|${String(limit)}|${JSON.stringify(query)}`,
        () => {
            const cachedRows = database
                .prepare(
                    `SELECT * FROM (${authorAggregate}) AS authors ${where}
                     ORDER BY works DESC, user_id DESC ${pagination}`,
                )
                .all(...params) as unknown as AuthorRow[]
            // 作者总数直接 COUNT(DISTINCT 作者键)，与聚合口径一致且不受分页影响。
            const totalRow = database
                .prepare(
                    `SELECT COUNT(DISTINCT ${authorKeySql('')}) AS total
                     FROM main.pixiv_illusts WHERE user_name <> ''`,
                )
                .get() as { total: number } | undefined
            return { rows: cachedRows, total: totalRow?.total ?? 0 }
        },
    )
    const rows = cached.rows
    const page = limit === null ? rows : rows.slice(0, limit)
    const last = page.at(-1)
    const localStats = localStatsByAuthor(database)
    const mergedPage = page.map((row) => {
        const entry = localStats.get(row.user_id)
        return entry === undefined ? row : { ...row, ...entry }
    })
    return {
        total: cached.total,
        items: mergedPage.map((row) => ({
            // 聚合出的 user_id 就是作者键，只有纯数字键才有在线能力。
            userId: row.user_id,
            online: isOnlineAuthorKey(row.user_id),
            userName: row.user_name,
            avatarUrl: row.avatar_url ?? null,
            avatarCacheKey: cacheKeyOfUrl(row.avatar_url),
            works: row.works,
            localPages: row.local_pages,
            assetCount: row.asset_count,
            coverLocalKey: row.cover_local_key,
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
 * 把作者查询结果映射成契约分页，媒体地址在调用线程按需签名。
 *
 * @param page 纯数据分页
 * @param view 媒体地址签名器
 * @returns 作者分页
 */
export function buildPixivAuthorPage(
    page: PixivAuthorQueryPage,
    view: PixivTagCoverOptions = {},
): PixivAuthorPage {
    return {
        total: page.total,
        nextCursor: page.nextCursor,
        items: page.items.map((item) => {
            let coverThumbUrl = item.coverRemoteUrl
            if (item.coverLocalKey !== null) {
                coverThumbUrl = view.localUrl?.(item.coverLocalKey) ?? item.coverRemoteUrl
            }
            return {
                userId: item.userId,
                online: item.online,
                userName: item.userName,
                avatarUrl: item.avatarUrl,
                avatarLocalUrl:
                    item.avatarCacheKey === null
                        ? null
                        : (view.avatarUrl?.(item.avatarCacheKey) ?? null),
                works: item.works,
                localPages: item.localPages,
                assetCount: item.assetCount,
                coverThumbUrl,
                coverRemoteUrl: item.coverRemoteUrl,
                complete: item.complete,
            }
        }),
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
/** 标签列表查询的纯数据项：保留缓存键，由调用线程签名。 */
export interface PixivTagQueryItem {
    readonly tag: string
    readonly translatedName: string
    readonly coverLocalKey: string | null
    readonly coverCacheKey: string | null
    readonly coverRemoteUrl: string | null
    readonly coverFetchedAt: number | null
    readonly coverSource: string | null
    readonly works: number
    readonly localPages: number
}

/** 标签列表查询分页（纯数据）。 */
export interface PixivTagQueryPage {
    readonly items: PixivTagQueryItem[]
    readonly nextCursor: string | null
    readonly total: number
}

/**
 * 查询标签汇总列表（纯数据，不含签名地址）。
 *
 * @param database Pixiv 资料库
 * @param query 查询条件
 * @param limit 每页条数；null 表示不分页
 * @returns 纯数据标签分页
 */
export function queryPixivTagsRaw(
    database: AppDatabase,
    query: PixivTagsQuery,
    limit: number | null,
): PixivTagQueryPage {
    // 标签聚合是整表 GROUP BY：按写入代次 + 行数签名缓存整页结果，翻页/重复进入不再重算。
    const cached = cachedAggregate(
        database,
        `tags|${String(limit)}|${JSON.stringify(query)}`,
        () => {
            const parts = buildTagQueryParts(query, limit)
            const rows = database
                .prepare(parts.rowsSql)
                .all(...parts.rowsParams) as unknown as TagRow[]
            const totalRow = database.prepare(parts.totalSql).get(...parts.totalParams) as
                { total: number } | undefined
            return { rows, total: totalRow?.total ?? 0 }
        },
    )
    const localStats = localPagesByTag(database)
    const rows = cached.rows.map((row) => {
        const matched = localStats.get(row.tag)
        return matched === undefined ? row : { ...row, local_pages: matched }
    })
    const page = limit === null ? rows : rows.slice(0, limit)
    const last = page.at(-1)
    return {
        total: cached.total,
        items: page.map((row) => ({
            tag: row.tag,
            translatedName: row.translated_name ?? '',
            coverLocalKey: row.cover_local_key,
            coverCacheKey: cacheKeyOfUrl(row.cover_url),
            coverRemoteUrl: row.cover_url,
            coverFetchedAt: row.cover_fetched_at,
            coverSource: row.cover_source,
            works: row.works,
            localPages: row.local_pages,
        })),
        nextCursor:
            limit !== null && rows.length > limit && last
                ? buildCursor(last.works, last.tag)
                : null,
    }
}

/**
 * 把标签查询结果映射成契约分页，并解析已落盘图标。
 *
 * @param page 纯数据分页
 * @param view 媒体地址签名器
 * @returns 标签分页
 */
export function buildPixivTagPage(
    page: PixivTagQueryPage,
    view: PixivTagCoverOptions = {},
): PixivTagPage {
    return {
        total: page.total,
        nextCursor: page.nextCursor,
        items: page.items.map((item) => {
            const icon = resolveTagIcon(
                {
                    cover_local_key: item.coverLocalKey,
                    cover_cache_key: item.coverCacheKey,
                    cover_url: item.coverRemoteUrl,
                    cover_fetched_at: item.coverFetchedAt,
                    cover_source: item.coverSource,
                },
                view,
            )
            return {
                tag: item.tag,
                translatedName: item.translatedName,
                coverLocalUrl: icon.coverLocalUrl,
                coverRemoteUrl: icon.coverRemoteUrl,
                coverSource: icon.coverSource,
                coverFetchedAt: icon.coverFetchedAt,
                works: item.works,
                localPages: item.localPages,
                complete: item.translatedName.length > 0 || icon.coverSource !== 'placeholder',
            }
        }),
    }
}

/**
 * 构造标签分页查询的 SQL 与参数。
 *
 * @param query 查询条件
 * @param limit 每页条数；null 表示不分页
 * @returns 查询语句与绑定参数
 */
function buildTagQueryParts(
    query: PixivTagsQuery,
    limit: number | null,
): {
    rowsSql: string
    rowsParams: (string | number)[]
    totalSql: string
    totalParams: (string | number)[]
} {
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
    return {
        rowsSql: `SELECT * FROM (${buildTagAggregate(pattern)}) AS tags ${where}
             ORDER BY works DESC, tag DESC ${pagination}`,
        rowsParams: params,
        totalSql: `SELECT COUNT(DISTINCT t.tag) AS total
             FROM main.pixiv_illust_tags AS it
             JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = it.pixiv_tag_id
             WHERE t.tag <> ''${pattern === null ? '' : " AND t.tag LIKE ? ESCAPE '\\'"}`,
        totalParams: pattern === null ? [] : [pattern],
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
    return buildPixivAuthorPage(queryPixivAuthorsRaw(database, query, query.limit), view)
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
    return buildPixivTagPage(queryPixivTagsRaw(database, query, query.limit), view)
}

/**
 * 统计本地相册里能解析出作品号、但 `pixiv_illusts` 尚无资料行的作品数。
 *
 * @param database 应用数据库
 * @returns 尚未入库的作品数
 */
function countUnlinkedWorks(database: AppDatabase): number {
    const ids = [...localIllustIds(database)]
    if (ids.length === 0) {
        return 0
    }
    let known = 0
    const statement = database.prepare(knownWorksSql)
    for (const chunk of paddedIdChunks(ids)) {
        const found = statement.all(...chunk) as unknown as { illust_id: string }[]
        known += found.length
    }
    return Math.max(0, ids.length - known)
}

/**
 * 统计本地相册 Pixiv 作品的资料同步进度。
 *
 * 总数只算本地相册中能解析出的去重作品号，已关联只算其中已经写入 `pixiv_illusts` 的作品；
 * 在线浏览缓存但没有本地文件的作品不参与进度，避免待同步数量虚高。
 *
 * @param database 应用数据库
 * @returns 本地作品总数、已关联数、待同步数
 */
export function readPixivSyncCounts(database: AppDatabase): {
    readonly total: number
    readonly linked: number
    readonly pending: number
    readonly failed: number
} {
    const ids = [...localIllustIds(database)]
    if (ids.length === 0) {
        return { total: 0, linked: 0, pending: 0, failed: 0 }
    }
    let linked = 0
    const statement = database.prepare(knownWorksSql)
    for (const chunk of paddedIdChunks(ids)) {
        const found = statement.all(...chunk) as unknown as { illust_id: string }[]
        linked += found.length
    }
    linked = Math.min(ids.length, linked)
    const localSet = new Set(ids)
    const failedRows = database
        .prepare('SELECT illust_id FROM pixiv_sync_queue WHERE attempts > 0')
        .all() as unknown as { illust_id: string }[]
    const failed = failedRows.filter((row) => localSet.has(row.illust_id)).length
    return { total: ids.length, linked, pending: Math.max(0, ids.length - linked), failed }
}

/**
 * 读取 Pixiv 总览计数。
 *
 * 本地口径按本地库里的全部记录统计：作品为 `pixiv_illusts` 整表行数、作者按作者键
 * 去重、标签按规范化关系表去重——不要求这些记录已经下载了本地文件。
 * “全部”口径的作品额外计入相册里尚未关联、能解析出作品号的资产。
 * 不复用列表查询拼计数，避免分页与排序影响“全部”口径。
 *
 * @param database 应用数据库
 * @param now 当前时间戳（毫秒），用于未关联作品计数的缓存判定
 * @returns 作品、图片、作者与标签的本地/全部计数
 * @throws {Error} 数据库查询失败时抛出
 */
export function readPixivOverview(database: AppDatabase): PixivOverview {
    // 总览要扫全表并展开标签；按写入代次 + 行数签名缓存，首页刷新与任务事件不再反复重算。
    return cachedAggregate(database, 'overview', () => {
        const works = database.prepare(overviewWorksSql).get() as { total: number } | undefined
        const authors = database.prepare(overviewAuthorsSql).get() as { total: number } | undefined
        const tags = database.prepare(overviewTagsSql).get() as { total: number } | undefined
        const cachedWorks = works?.total ?? 0
        const authorTotal = authors?.total ?? 0
        const tagTotal = tags?.total ?? 0
        const localImages = localPageCount(database)
        return {
            // 本地作品为本地库全部记录；相册里还没关联的作品只算进「全部」。
            works: {
                local: cachedWorks,
                total: cachedWorks + countUnlinkedWorks(database),
            },
            images: { local: localImages, total: localImages },
            authors: { local: authorTotal, total: authorTotal },
            tags: { local: tagTotal, total: tagTotal },
            sync: readPixivSyncCounts(database),
        }
    })
}

/**
 * 按需补全标签图标：从 Pixiv 标签详情接口取 `pixpedia.image`，落盘并写回资料表。
 *
 * 只在调用方显式要求时联网，列表查询本身永远不抓图。每个标签一次
 * `/ajax/search/tags/{tag}`，把图标落到 cover 分区并标记 `cover_source = 'pixpedia'`。
 * 7 天内已用同一接口抓过的标签（`cover_source = 'pixpedia'` 且 `cover_fetched_at` 在窗口内）
 * 直接跳过，避免滚动反复烧配额。上游标签没有图标时清掉旧来源的 URL 并写入时间戳，
 * 这样它不会每轮都被当成「从未抓取」；落盘失败保留上游地址，列表仍可走代理展示。
 *
 * @param options 补全选项
 * @returns 抓取、跳过与失败计数
 * @throws {Error} 未提供 `onError` 且某个标签失败时抛出（已成功的标签保持写入）
 */
export async function refreshTagCovers(
    options: RefreshTagCoversOptions,
): Promise<RefreshTagCoversResult> {
    const now = toUnixSeconds(options.now?.() ?? Date.now())
    const freshSec = Math.floor((options.freshMs ?? TAG_COVER_FRESH_MS) / 1000)
    const unique = [...new Set(options.tags.filter((tag) => tag.length > 0))].slice(
        0,
        TAG_COVER_BATCH_LIMIT,
    )
    let fetched = 0
    let skipped = 0
    let failed = 0
    const readExisting = options.database.prepare(
        `SELECT cover_fetched_at AS cover_fetched_at, cover_source AS cover_source
         FROM pixiv_tags WHERE tag = ?`,
    )
    const writeIcon = options.database.prepare(
        `INSERT INTO main.pixiv_tags (tag, cover_url, cover_local_key, cover_fetched_at, cover_source)
         VALUES (?, ?, ?, ?, 'pixpedia')
         ON CONFLICT(tag) DO UPDATE SET
            cover_url = excluded.cover_url,
            cover_local_key = excluded.cover_local_key,
            cover_fetched_at = excluded.cover_fetched_at,
            cover_source = 'pixpedia'`,
    )
    const touchFetchedAt = options.database.prepare(
        'UPDATE main.pixiv_tags SET cover_fetched_at = ? WHERE tag = ?',
    )
    for (const tag of unique) {
        const row = readExisting.get(tag) as
            { cover_fetched_at: number; cover_source: string } | undefined
        const fetchedAt = row?.cover_fetched_at ?? 0
        const fromTagDetail = row?.cover_source === 'pixpedia'
        if (
            options.refresh !== true &&
            fromTagDetail &&
            fetchedAt > 0 &&
            now - fetchedAt < freshSec
        ) {
            skipped += 1
            continue
        }
        try {
            const info = await options.client.tagDetail(tag)
            const remote = info.imageUrl
            // 已是标签详情图标、这次上游却没返回配图：保留旧图，只刷新抓取时间，避免临时异常抹掉图标。
            if (remote === null && fromTagDetail) {
                touchFetchedAt.run(now, tag)
                fetched += 1
                continue
            }
            let localKey: string | null = null
            if (remote !== null && options.cache) {
                try {
                    const entry = await options.cache.ensure({
                        partition: 'cover',
                        url: remote,
                        ...(options.priority === undefined ? {} : { priority: options.priority }),
                    })
                    localKey = entry.cacheKey
                } catch {
                    // 落盘失败保留上游地址，列表仍可走代理展示。
                    localKey = null
                }
            }
            writeIcon.run(tag, remote, localKey, now)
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
 * 批量读取标签图标状态。
 *
 * 只读 `pixiv_tags` 与图片缓存索引，不联网；结果按请求里的标签顺序返回，
 * 从未补全过的标签给出占位状态，供前端直接合并回标签列表。
 *
 * @param database 应用数据库
 * @param tags 标签原文列表
 * @param view 资料图片的展示选项
 * @returns 按请求顺序排列的标签图标
 */
export function readPixivTagIcons(
    database: AppDatabase,
    tags: readonly string[],
    view: PixivTagCoverOptions = {},
): PixivTagIcon[] {
    const unique = [...new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0))]
    if (unique.length === 0) {
        return []
    }
    const statement = database.prepare(tagIconsSql)
    const rows: (TagIconRow & { readonly tag: string })[] = []
    for (const chunk of paddedIdChunks(unique)) {
        rows.push(
            ...(statement.all(...chunk) as unknown as (TagIconRow & { readonly tag: string })[]),
        )
    }
    const byTag = new Map(rows.map((row) => [row.tag, row]))
    return unique.map((tag) => {
        const row = byTag.get(tag)
        if (!row) {
            return {
                tag,
                coverLocalUrl: null,
                coverRemoteUrl: null,
                coverSource: 'placeholder' as const,
                coverFetchedAt: 0,
            }
        }
        return {
            tag,
            ...resolveTagIcon({ ...row, cover_cache_key: cacheKeyOfUrl(row.cover_url) }, view),
        }
    })
}
