import { AppError, textValue } from '../../../renderer/contracts'
import { setTimeout as delay } from 'node:timers/promises'
import pRetry from 'p-retry'
import { pixivFetch } from './pixiv-connection'
import { pixivAppHeaders, pixivWebHeaders } from './headers'
import { assertSpotlightArticleUrl, MAX_SPOTLIGHT_HTML_CHARS } from './spotlight'
import { parseJsonText, readResponseTextLimited } from '../../util/json-parse-text'

/** 403 响应体里的限流关键词：命中即认定是风控，而不是权限问题。 */
const RATE_LIMIT_REASON_PATTERN = /(rate[_-]?limit|too[_-]?many|abuse|captcha|temporarily)/i

/**
 * 403 响应体里的权限关键词：命中即认定「无权访问」（私密作品、R18 限制、已删除）。
 *
 * 只认这些明确措辞：认不出来一律按「无法判断」处理，由调用方走保守路径
 * （先续期、再当风控），避免把限流误判成权限问题而失去全局冷却保护。
 */
const PERMISSION_REASON_PATTERN = /(not[_-]?found|forbidden|permission|private|r18|restrict)/i

/** 可退避重试的失败：429/5xx 或网络层错误，携带 Retry-After 建议等待时间。 */
class RetryableError extends AppError {
    /** Retry-After 换算的等待毫秒；未提供时为 0 */
    readonly retryAfterMs: number
    /** 是否由上游限流触发 */
    readonly rateLimited: boolean

    /**
     * 创建可重试错误。
     *
     * @param message 面向用户的错误说明
     * @param retryAfterMs Retry-After 换算的等待毫秒
     * @param rateLimited 是否由限流触发
     */
    constructor(message: string, retryAfterMs = 0, rateLimited = false) {
        // 限流单独成码：路由层可映射成 429，界面能显示「稍后重试」而不是「引擎不可用」。
        super(rateLimited ? 'RATE_LIMITED' : 'UNAVAILABLE', message)
        this.retryAfterMs = retryAfterMs
        this.rateLimited = rateLimited
    }
}

/**
 * 判断错误是否由 Pixiv 限流触发。
 *
 * @param error 捕获的错误
 * @returns 限流错误时为 true
 */
export function isPixivRateLimitError(error: unknown): boolean {
    if (error instanceof RetryableError) {
        return error.rateLimited
    }
    return error instanceof AppError && error.code === 'RATE_LIMITED'
}

/** 自适应间隔上限。 */
const MAX_ADAPTIVE_INTERVAL_MS = 8_000

/**
 * 默认基础间隔与抖动幅度。
 *
 * 固定间隔会让每个请求的到达节奏完全均匀，上游风控更容易识别，因此叠加随机
 * 抖动。基础值不能太大：2 万件作品按 2s 一件要跑几十小时，用户看到的就是
 * 「同步卡住」；真正的安全网是 429 后的自适应退避（升到 8s 并写进程级冷却）。
 */
const DEFAULT_MIN_INTERVAL_MS = 1_000

/** 默认抖动上限（毫秒）：实际间隔 = 基础间隔 + [0, 抖动)。 */
const DEFAULT_JITTER_MS = 600

/** 单次限流冷却上限：上游给再长也不把任务卡死。 */
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60_000

/**
 * 单次请求内允许等待的冷却时间。
 *
 * 联网路由由前端在 30 秒级超时；在请求里睡满 10 分钟只会让调用方先超时、
 * 引擎却还挂着，用户重试还会叠加请求。超过这个上限就立刻按「限流」失败，
 * 由任务中心预约下一次同步。
 */
const MAX_INLINE_COOLDOWN_WAIT_MS = 10_000

/** Pixiv 客户端参数。 */
export interface PixivClientOptions {
    /** access token */
    readonly accessToken: string
    /** 当前登录用户 ID，收藏列表接口必需 */
    readonly userId?: string | null
    /**
     * 动态读取当前登录用户 ID；凭据续期补上 userId 后无需重建客户端即可生效。
     *
     * @returns 用户 ID；未登录时为 null
     */
    readonly userIdProvider?: () => string | null
    /** API 基地址 */
    readonly baseUrl?: string
    /** 基础请求间隔毫秒，默认 1000（均衡档）；实际间隔会再叠加随机抖动 */
    readonly minIntervalMs?: number
    /** 随机抖动上限毫秒，默认 600：实际间隔 = 基础间隔 + [0, 抖动) */
    readonly jitterMs?: number
    /** 注入随机源（0–1），测试里固定为 0 可取到最小间隔 */
    readonly random?: () => number
    /** 最大重试次数，默认 3 */
    readonly maxRetries?: number
    /** 单次请求超时毫秒，默认 20000 */
    readonly timeoutMs?: number
    /** 同时在途的 API 请求上限，默认 4：交互通道不叠间隔时也不能无上限并发打上游 */
    readonly maxConcurrentRequests?: number
    /** 注入 fetch；注入后不再按连接方式解析 */
    readonly fetchImpl?: typeof fetch
    /**
     * 注入 fetch 工厂，默认 pixivFetch。
     *
     * 工厂每次发请求时才调用，因此设置里改代理或连接方式后无需重建客户端即可生效；
     * 测试用它可以断言客户端确实走了模块化请求包装，而不是裸 fetch。
     */
    readonly fetchFactory?: () => typeof fetch
    /** 注入时钟 */
    readonly now?: () => number
    /** 注入休眠 */
    readonly sleep?: (ms: number) => Promise<void>
    /**
     * 访问令牌失效时的续期回调。
     *
     * 返回新的 access token 时本客户端会用新令牌重放一次请求；
     * 返回 null 或未提供时按"登录已失效"抛出。
     */
    readonly onUnauthorized?: (() => Promise<string | null>) | undefined
}

/**
 * 把上游的像素尺寸归一化为正整数或 null。
 *
 * 上游可能返回字符串、0 或负数；这些值用于瀑布流排版，必须是有效正数。
 *
 * @param value 上游原始值
 * @returns 正整数像素值；非法时为 null
 */
function positiveOrNull(value: unknown): number | null {
    const size = Number(value)
    return Number.isInteger(size) && size > 0 ? size : null
}

/**
 * 把上游的计数归一化为非负整数。
 *
 * 上游可能返回字符串、负数或缺省；统计只用于展示，非法值统一按 0。
 *
 * @param value 上游原始值
 * @returns 非负整数
 */
/**
 * 把可选统计字段转为非负整数；字段缺失或非法时返回 null（交给界面省略而不是显示 0）。
 *
 * @param value 上游原始值
 * @returns 非负整数或 null
 */
function optionalCount(value: unknown): number | null {
    if (value === undefined || value === null || value === '') {
        return null
    }
    const count = Number(value)
    return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : null
}

function countOf(value: unknown): number {
    const count = Number(value)
    return Number.isInteger(count) && count > 0 ? count : 0
}

/**
 * 判断可选数组字段的结构是否合法。
 *
 * 上游的 illusts / meta_pages / tags / frames 都是数组结构，
 * 偶发返回对象时后续 map 会直接抛 TypeError；先判结构再消费，
 * 才能把上游异常归一成可重试错误而不是内部错误。
 *
 * @param value 上游原始值
 * @returns 缺省或确实是数组时为 true
 */
function isOptionalArray(value: unknown): boolean {
    return value === undefined || value === null || Array.isArray(value)
}

/**
 * 解析上游的系列信息。
 *
 * 单篇作品没有 `series` 节点；有节点但缺 ID 或标题时也按「无系列」处理，
 * 避免把空壳写进详情面板。
 *
 * @param raw 上游系列节点
 * @returns 系列信息；缺失或不完整时为 null
 */
function seriesOf(
    raw: { readonly id?: unknown; readonly title?: unknown; readonly order?: unknown } | undefined,
): { id: string; title: string; order: number } | null {
    const id = normalizeId(raw?.id)
    const title = typeof raw?.title === 'string' ? raw.title : ''
    if (id === null || title === '') {
        return null
    }
    return { id, title, order: countOf(raw?.order) }
}

/**
 * 把上游的 ID 字段统一成字符串或 null。
 *
 * 上游同一字段在不同接口里既可能是数字也可能是字符串；只认字符串会让整批作品的
 * 作者 ID 变成 null，作者维度因此完全聚合不出来。
 *
 * @param value 上游原始值
 * @returns 非空字符串，或 null
 */
function normalizeId(value: unknown): string | null {
    if (typeof value === 'string') {
        return value.length > 0 ? value : null
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value)
    }
    return null
}

/**
 * 校验并归一化标签详情里的图标地址。
 *
 * 只接受 Pixiv 自有域名（pximg.net / pixiv.net）的 https 地址：
 * 图标随后会经 `/pixiv/image` 代理或直接展示，非白名单地址一律丢弃。
 *
 * @param value 上游原始地址
 * @returns 可用的 https 地址；缺失或不在白名单内时为 null
 */
function pixivImageUrlOrNull(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null
    }
    const trimmed = value.trim()
    if (trimmed.length === 0) {
        return null
    }
    try {
        const url = new URL(trimmed)
        if (url.protocol !== 'https:') {
            return null
        }
        return /(^|\.)(pximg\.net|pixiv\.net)$/i.test(url.hostname) ? url.toString() : null
    } catch {
        return null
    }
}

/** 动图帧信息。 */
interface PixivUgoiraFrame {
    /** 帧文件名 */
    readonly file: string
    /** 帧间隔毫秒 */
    readonly delay: number
}

/** 动图元数据。 */
export interface PixivUgoiraMeta {
    /** ZIP 下载地址 */
    readonly zipUrl: string
    /** 帧序列 */
    readonly frames: readonly PixivUgoiraFrame[]
}

/** 用户列表项（关注 / 粉丝）。 */
interface PixivUserBrief {
    /** 用户 ID */
    readonly userId: string
    /** 昵称 */
    readonly userName: string
    /** 账号（@ 后的部分） */
    readonly account: string
    /** 头像地址 */
    readonly avatarUrl: string | null
    /** 是否已关注 */
    readonly following: boolean
}

/** 用户列表分页结果。 */
export interface PixivUserListPage {
    /** 当页用户 */
    readonly users: readonly PixivUserBrief[]
    /** 下一页偏移，无更多时为 null */
    readonly nextOffset: number | null
}

/** 评论。 */
interface PixivComment {
    /** 评论 ID */
    readonly id: string
    /** 正文（纯文本） */
    readonly content: string
    /** 评论者 ID */
    readonly userId: string
    /** 评论者昵称 */
    readonly userName: string
    /** 评论者头像 */
    readonly avatarUrl: string | null
    /** 父评论 ID；顶层评论为 null */
    readonly parentCommentId: string | null
    /** 发表时间（ISO 8601） */
    readonly created: string
    /** 是否有回复 */
    readonly hasReplies: boolean
}

/** 评论分页。 */
export interface PixivCommentPage {
    /** 当页评论 */
    readonly comments: readonly PixivComment[]
    /** 下一页偏移；无更多时为 null */
    readonly nextOffset: number | null
}

/** 特辑条目。 */
interface PixivSpotlightItem {
    /** 特辑 ID */
    readonly id: string
    /** 标题 */
    readonly title: string
    /** 封面缩略图 */
    readonly thumbnail: string | null
    /** 上游文章地址 */
    readonly articleUrl: string
    /** 发布日期 */
    readonly publishDate: string
}

/** 特辑分页。 */
export interface PixivSpotlightPage {
    /** 当页特辑 */
    readonly items: readonly PixivSpotlightItem[]
    /** 下一页偏移；无更多时为 null */
    readonly nextOffset: number | null
}

/** 收藏标签。 */
export interface PixivBookmarkTag {
    /** 标签名 */
    readonly name: string
    /** 收藏数 */
    readonly count: number
}

/** 收藏列表分页结果。 */
export interface PixivBookmarksPage {
    /** 当页插画 */
    readonly illusts: readonly PixivIllustDetail[]
    /** 下一页偏移，无更多结果时为 null */
    readonly nextOffset: number | null
}

/** 插画详情。 */
export interface PixivIllustDetail {
    /** 插画 ID */
    readonly id: string
    /** 标题 */
    readonly title: string
    /** 作者 */
    readonly userName: string
    /** 作者 ID */
    readonly userId: string | null
    /** 作者头像地址（px_170x170，回退 medium）；上游未返回时为 null */
    readonly authorAvatarUrl: string | null
    /** 页数 */
    readonly pageCount: number
    /** 原图地址 */
    readonly urls: readonly string[]
    /** 方形缩略图地址，列表展示优先使用 */
    readonly thumbUrl: string | null
    /** 标签（原文） */
    readonly tags: readonly string[]
    /** 标签（译名） */
    readonly translatedTags: readonly string[]
    /** 是否为动图（ugoira）作品 */
    readonly isUgoira: boolean
    /** 首图像素宽度；上游未返回时为 null */
    readonly width?: number | null
    /** 首图像素高度；上游未返回时为 null */
    readonly height?: number | null
    /** 作品类型：插画、漫画或动图 */
    readonly illustType?: 'illust' | 'manga' | 'ugoira'
    /** 发布时间（ISO 8601）；上游未返回时为 null */
    readonly createDate?: string | null
    /** 分级：0 全年龄 / 1 R-18 / 2 R-18G */
    readonly xRestrict?: 0 | 1 | 2
    /** 上游内容分级（1 一般 / 2 敏感 / 4 需登录 / 6 R-18） */
    readonly sanityLevel?: number
    /** 上游 AI 标记：2 表示 AI 生成 */
    readonly aiType?: 0 | 1 | 2
    /** 浏览、收藏与评论数 */
    readonly stats?: {
        readonly views: number
        readonly bookmarks: number
        readonly comments: number
    }
    /** 作品简介 */
    readonly description?: string
    /** 所属系列；单篇作品为 null */
    readonly series?: { readonly id: string; readonly title: string; readonly order: number } | null
}

/** 作者资料（上游账号页）。 */
export interface PixivUserDetail {
    /** 作者 ID */
    readonly userId: string
    /** 作者昵称 */
    readonly userName: string
    /** 上游账号（@handle）；上游未返回时为空串 */
    readonly account: string
    /** 作者自述；上游未返回时为空串 */
    readonly comment: string
    /** 头像地址；上游未返回时为 null */
    readonly avatarUrl: string | null
    /** 个人主页封面地址；上游未返回时为 null */
    readonly coverUrl: string | null
    /** 当前账号是否已关注该作者；上游没给这个字段时为 null（未知，不要覆盖本地记录） */
    readonly following: boolean | null
    /** 上游公开作品总数 */
    readonly totalWorks: number
    /** 关注的人数；上游未返回时为 null */
    readonly followingCount: number | null
    /** 粉丝数；上游未返回时为 null */
    readonly followerCount: number | null
}

/** 插画列表分页（作者作品与标签搜索共用）。 */
export interface PixivIllustListPage {
    /** 当页插画 */
    readonly illusts: readonly PixivIllustDetail[]
    /** 下一页偏移，无更多结果时为 null */
    readonly nextOffset: number | null
}

/** 上游返回的标签译名。 */
interface PixivTagTranslation {
    /** 标签原文 */
    readonly name: string
    /** 标签译名 */
    readonly translatedName: string
}

/** 标签搜索分页：除插画外还带一份标签译名表，供标签资料补全使用。 */
export interface PixivIllustSearchPage extends PixivIllustListPage {
    /** 本次搜索返回的标签译名（原文 → 译名去重后） */
    readonly tagTranslations: readonly PixivTagTranslation[]
}

/** 热门标签条目。 */
export interface PixivTrendingTagItem {
    /** 标签原文 */
    readonly tag: string
    /** 译名；上游没有时为空串 */
    readonly translatedName: string
}

/**
 * Pixiv 标签详情（网页标签详情接口）。
 *
 * 图标 `imageUrl` 来自响应里的 `pixpedia.image`，即 Pixiv 标签详情页展示的标签图标；
 * 标签没有百科条目或没有配图时为 null。
 */
export interface PixivTagDetailInfo {
    /** 标签原文 */
    readonly tag: string
    /** 标签百科摘要；没有时为空串 */
    readonly abstract: string
    /** 标签详情图标地址（pximg）；没有时为空串 */
    readonly imageUrl: string | null
    /** 百科配图对应的作品 ID；没有时为 null */
    readonly illustId: string | null
    /** 标签读法（假名）；没有时为空串 */
    readonly yomigana: string
}

/** 搜索联想原始响应。 */
interface RawAutocompletePayload {
    readonly search_auto_complete_keywords?: readonly unknown[]
}

/** 热门标签原始响应。 */
interface RawTrendingTagsPayload {
    readonly trend_tags?: readonly {
        readonly tag?: unknown
        readonly translated_name?: unknown
    }[]
}

/** 搜索排序：最新、最早、综合人气与分性别人气（人气需官方会员，失败由调用方处理）。 */
type PixivSearchOrder =
    'date_desc' | 'date_asc' | 'popular_desc' | 'popular_male_desc' | 'popular_female_desc'

/** 搜索对象：部分匹配标签、完整匹配标签、标题与说明。 */
type PixivSearchTarget = 'partial_match_for_tags' | 'exact_match_for_tags' | 'title_and_caption'

/** 标签搜索参数。 */
export interface PixivSearchOptions {
    /** 搜索词，通常就是标签原文 */
    readonly word: string
    /** 起始偏移，默认 0 */
    readonly offset?: number
    /** 单页数量，默认 30 */
    readonly limit?: number
    /** 排序方式，默认按发布时间倒序 */
    readonly order?: PixivSearchOrder
    /** 搜索对象，默认部分匹配标签 */
    readonly searchTarget?: PixivSearchTarget
}

/**
 * 排行榜类型。
 *
 * 对应上游 `/v1/illust/ranking` 的 `mode` 参数；推荐流只用日榜。
 */
export type PixivRankingMode =
    | 'day'
    | 'day_male'
    | 'day_female'
    | 'week_original'
    | 'week_rookie'
    | 'week'
    | 'month'
    | 'day_ai'
    | 'day_r18_ai'
    | 'day_r18'
    | 'week_r18'
    | 'week_r18g'

/** 收藏状态。 */
export interface PixivBookmarkState {
    /** 是否已收藏 */
    readonly bookmarked: boolean
    /** 收藏可见性 */
    readonly restrict: 'public' | 'private'
}

/** Pixiv 原始插画节点。 */
interface RawIllust {
    readonly id?: unknown
    readonly title?: unknown
    readonly type?: unknown
    readonly user?: {
        readonly id?: unknown
        readonly name?: unknown
        readonly profile_image_urls?: {
            readonly px_170x170?: unknown
            readonly medium?: unknown
        }
    }
    readonly page_count?: unknown
    readonly meta_pages?: readonly {
        readonly image_urls?: {
            readonly original?: unknown
            readonly square_medium?: unknown
            readonly medium?: unknown
            readonly large?: unknown
        }
    }[]
    readonly image_urls?: {
        readonly original?: unknown
        readonly square_medium?: unknown
        readonly medium?: unknown
        readonly large?: unknown
    }
    /*
     * 单页作品（page_count = 1）的原图只出现在这里：详情响应对单页作品给的是
     * 空 meta_pages，而 image_urls 来自列表口径、没有 original。
     */
    readonly meta_single_page?: {
        readonly original_image_url?: unknown
        readonly large_image_url?: unknown
    }
    readonly width?: unknown
    readonly height?: unknown
    readonly create_date?: unknown
    readonly x_restrict?: unknown
    readonly sanity_level?: unknown
    readonly illust_ai_type?: unknown
    readonly total_view?: unknown
    readonly total_bookmarks?: unknown
    readonly comment_count?: unknown
    readonly description?: unknown
    readonly series?: { readonly id?: unknown; readonly title?: unknown; readonly order?: unknown }
    readonly tags?: readonly { readonly name?: unknown; readonly translated_name?: unknown }[]
}

/** Pixiv 原始作者节点。 */
/**
 * 把上游用户对象映射为界面使用的精简字段。
 *
 * @param user 上游用户对象
 * @returns 用户摘要
 */
function toUserBrief(user: RawUser): PixivUserBrief {
    const avatar = user.profile_image_urls?.px_170x170 ?? user.profile_image_urls?.medium
    return {
        userId: normalizeId(user.id) ?? '',
        userName: typeof user.name === 'string' ? user.name : '',
        account: typeof user.account === 'string' ? user.account : '',
        avatarUrl: typeof avatar === 'string' ? avatar : null,
        following: user.is_followed === true,
    }
}

interface RawUser {
    readonly id?: unknown
    readonly name?: unknown
    readonly account?: unknown
    readonly comment?: unknown
    readonly is_followed?: unknown
    readonly profile_image_urls?: {
        readonly px_170x170?: unknown
        readonly medium?: unknown
    }
}

/** 上游用户资料字段：`/v1/user/detail` 顶层 `profile`。 */
interface RawUserProfileFields {
    /** 主页背景图；作者页真正的背景字段，缺失时才回退到插画封面 */
    readonly background_image_url?: unknown
    readonly image_urls?: {
        readonly medium?: unknown
        readonly big?: unknown
    }
    readonly total_illusts?: unknown
    readonly total_follow_users?: unknown
    readonly total_follower?: unknown
    readonly total_follower_users?: unknown
}

/**
 * 计算下一页偏移：优先解析上游 `next_url` 自带的 offset 参数，
 * 缺失时按本次偏移与页长递推；没有 next_url 表示已到末页。
 *
 * @param nextUrl 上游返回的 next_url
 * @param offset 本次请求的偏移
 * @param fallbackStep 未给出 offset 时的页长（已返回条数或请求页长）
 * @returns 下一页偏移；没有下一页时为 null
 */
function nextOffsetOf(nextUrl: unknown, offset: number, fallbackStep: number): number | null {
    if (typeof nextUrl !== 'string' || nextUrl.length === 0) {
        return null
    }
    try {
        const raw = new URL(nextUrl).searchParams.get('offset')
        if (raw !== null) {
            const parsed = Number(raw)
            if (Number.isInteger(parsed) && parsed >= 0) {
                return parsed
            }
        }
    } catch {
        // 非法地址交给兜底步长
    }
    return offset + Math.max(1, fallbackStep)
}

/** 插画列表类响应（作者作品、标签搜索、收藏列表共用）。 */
interface RawIllustListPayload {
    readonly illusts?: readonly RawIllust[]
    readonly next_url?: unknown
}

/** 标签搜索响应：除插画外还带若干处译名线索。 */
interface RawSearchPayload extends RawIllustListPayload {
    /** 搜索结果附带的标签译名表 */
    readonly tag_translations?: readonly {
        readonly name?: unknown
        readonly translated_name?: unknown
    }[]
    /** 相关标签（官方为 tag/translated_name 组合） */
    readonly related_tags?: readonly {
        readonly tag?: unknown
        readonly translated_name?: unknown
    }[]
}

/**
 * 收集一次搜索响应里所有可见的标签译名。
 *
 * 官方在不同端点/版本里把译名放在 `tag_translations`、`related_tags` 或插画标签里，
 * 这里统一按「原文 → 译名」去重合并，先出现的优先，调用方只需按原文查一次。
 *
 * @param payload 搜索响应
 * @returns 标签译名列表
 */
function collectTagTranslations(payload: RawSearchPayload): PixivTagTranslation[] {
    const seen = new Map<string, string>()
    /**
     * 记录一条译名。
     *
     * @param name 标签原文
     * @param translated 标签译名
     * @returns 无
     */
    const push = (name: unknown, translated: unknown): void => {
        if (typeof name !== 'string' || name.length === 0) {
            return
        }
        if (typeof translated !== 'string' || translated.length === 0) {
            return
        }
        if (!seen.has(name)) {
            seen.set(name, translated)
        }
    }
    for (const item of payload.tag_translations ?? []) {
        push(item.name, item.translated_name)
    }
    for (const item of payload.related_tags ?? []) {
        push(item.tag, item.translated_name)
    }
    for (const illust of payload.illusts ?? []) {
        for (const tag of illust.tags ?? []) {
            push(tag.name, tag.translated_name)
        }
    }
    return [...seen].map(([name, translatedName]) => ({ name, translatedName }))
}

/**
 * Pixiv API 客户端，内置客户端请求头、限流、超时、429 退避与令牌自动续期。
 */
export class PixivClient {
    private accessToken: string
    private readonly userId: string | null
    private readonly userIdProvider: (() => string | null) | null
    private readonly baseUrl: string
    private readonly minIntervalMs: number
    private readonly jitterMs: number
    private readonly random: () => number
    private readonly maxRetries: number
    private readonly timeoutMs: number
    private readonly fetchImpl: typeof fetch | null
    private readonly fetchFactory: () => typeof fetch
    private readonly now: () => number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly onUnauthorized: (() => Promise<string | null>) | undefined
    private lastRequestAt = 0
    /** 发送节奏串行链：并发请求按序预约时间槽，避免同时读到同一 lastRequestAt 后一起发出（PIX-07）。 */
    private paceTail: Promise<void> = Promise.resolve()
    /** 本客户端的限流冷却截止时间（毫秒，按注入时钟计算）。 */
    private rateLimitUntil = 0
    /** 连续限流次数，用于没有 Retry-After 时的指数退避。 */
    private rateLimitStrikes = 0
    /**
     * 限流后临时加大的请求间隔。
     *
     * 固定 800ms 在批量同步时仍可能持续触发 429：一旦被限流就退到 2s 起，
     * 之后每个成功请求回落 50ms，既不会长期卡死，也不会立刻又打满。
     */
    private adaptiveIntervalMs = 0
    /** 同时在途的 API 请求上限。 */
    private readonly maxConcurrentRequests: number
    /** 当前在途的 API 请求数。 */
    private activeRequests = 0
    /** 等待请求名额的排队者；名额释放时直接移交，避免并发竞态超限。 */
    private readonly requestWaiters: (() => void)[] = []
    /**
     * 同参数在途只读请求合并。
     *
     * 作品/作者/标签详情在查看器、抽屉与资料补全里会被并发请求多次；
     * 同键共享一次上游请求，失败也共享同一个拒绝，避免重复消耗配额。
     */
    private readonly inflightReads = new Map<string, Promise<unknown>>()

    /**
     * 创建客户端。
     *
     * @param options 参数
     */
    constructor(options: PixivClientOptions) {
        this.accessToken = options.accessToken
        this.userId =
            typeof options.userId === 'string' && options.userId.length > 0 ? options.userId : null
        this.userIdProvider = options.userIdProvider ?? null
        this.baseUrl = (options.baseUrl ?? 'https://app-api.pixiv.net').replace(/\/$/, '')
        this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
        this.jitterMs = Math.max(0, options.jitterMs ?? DEFAULT_JITTER_MS)
        this.random = options.random ?? Math.random
        this.maxRetries = options.maxRetries ?? 3
        this.timeoutMs = options.timeoutMs ?? 20_000
        this.maxConcurrentRequests = Math.max(1, Math.floor(options.maxConcurrentRequests ?? 4))
        this.fetchImpl = options.fetchImpl ?? null
        // 默认走按连接方式与代理设置解析的 fetch，且每次请求重新解析，设置更新立即生效。
        this.fetchFactory = options.fetchFactory ?? (() => pixivFetch())
        this.now = options.now ?? Date.now
        this.sleep = options.sleep ?? ((ms) => delay(ms).then(() => undefined))
        this.onUnauthorized = options.onUnauthorized
    }

    /**
     * 解析当前登录用户 ID；优先取动态来源，避免凭据续期后仍用旧的空值。
     *
     * @returns 用户 ID；未登录时为 null
     */
    private currentUserId(): string | null {
        const provided = this.userIdProvider?.()
        if (typeof provided === 'string' && provided.length > 0) {
            return provided
        }
        return this.userId
    }

    /**
     * 读取当前限流冷却剩余时间。
     *
     * @param now 当前时间；省略时使用客户端注入的时钟
     * @returns 剩余毫秒
     */
    rateLimitRemainingMs(now = this.now()): number {
        return Math.max(0, this.rateLimitUntil - now)
    }

    /**
     * 清空本客户端的限流状态。
     *
     * 冷却与自适应间隔属于客户端实例，不会影响其它账号或客户端。
     *
     * @returns 无
     */
    resetRateLimitState(): void {
        this.rateLimitUntil = 0
        this.rateLimitStrikes = 0
        this.adaptiveIntervalMs = 0
    }

    /**
     * 记录一次限流并延长本客户端的冷却。
     *
     * @param waitMs 建议等待毫秒
     * @returns 实际生效的等待毫秒
     */
    private registerRateLimit(waitMs: number): number {
        this.rateLimitStrikes = Math.min(6, this.rateLimitStrikes + 1)
        const fallback = Math.min(MAX_RATE_LIMIT_WAIT_MS, 1000 * 2 ** this.rateLimitStrikes)
        const effective = Math.min(MAX_RATE_LIMIT_WAIT_MS, waitMs > 0 ? waitMs : fallback)
        // 与请求节奏共用注入时钟，避免测试虚拟时间与真实时间混算。
        this.rateLimitUntil = Math.max(this.rateLimitUntil, this.now() + effective)
        return effective
    }

    /**
     * 按剩余配额主动放慢请求节奏。
     *
     * 上游会在响应头给出当窗口剩余次数；等到真正 429 才退避，用户看到的就是
     * 「跑到一半停住」。这里在余量见底前先拉开间隔，把限流挡在发生之前。
     *
     * @param raw 响应头里的剩余次数
     * @returns 无
     */
    private paceByRemainingQuota(raw: string | null): void {
        if (raw === null) {
            return
        }
        const remaining = Number(raw)
        if (!Number.isFinite(remaining)) {
            return
        }
        // 余量越低，间隔越大：≤30 先到 1.2s，归零前后到 2.5s，给窗口恢复留时间。
        const target =
            remaining <= 0 ? 2_500 : remaining <= 10 ? 2_000 : remaining <= 30 ? 1_200 : 0
        if (target === 0) {
            return
        }
        // 加一点抖动，避免多个任务在同一时刻再次齐步打上去。
        const jitter = Math.round(this.random() * 300)
        this.adaptiveIntervalMs = Math.max(
            this.adaptiveIntervalMs,
            Math.min(MAX_ADAPTIVE_INTERVAL_MS, target + jitter),
        )
    }

    /**
     * 可被 AbortSignal 中断的等待。
     *
     * @param ms 等待毫秒
     * @param signal 取消信号
     * @returns 无
     * @throws {Error} 信号中断时抛出 AbortError
     */
    private async waitAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
        if (!signal) {
            await this.sleep(ms)
            return
        }
        if (signal.aborted) {
            throw new DOMException('已取消', 'AbortError')
        }
        try {
            await delay(ms, undefined, { signal })
        } catch {
            // 统一成与其它取消路径一致的 DOMException，调用方只按 name 判断。
            throw new DOMException('已取消', 'AbortError')
        }
    }

    /**
     * 串行预约一个请求发送时间槽：在临界区内计算等待、等待并更新 lastRequestAt。
     *
     * @param signal 取消信号
     * @returns 无
     * @throws {RetryableError} 冷却过长时快速失败
     */
    private async reserveRequestSlot(signal?: AbortSignal | null): Promise<void> {
        const previous = this.paceTail
        let release: () => void = () => undefined
        this.paceTail = new Promise<void>((resolve) => {
            release = resolve
        })
        await previous
        try {
            const now = this.now()
            // 每次请求重新掷一次抖动：均匀间隔会被上游当成爬虫节奏。
            const interval = this.minIntervalMs + Math.round(this.random() * this.jitterMs)
            const intervalWait = interval - (now - this.lastRequestAt)
            const cooldownWait = Math.max(0, this.rateLimitUntil - now)
            const adaptiveWait = this.adaptiveIntervalMs - (now - this.lastRequestAt)
            if (cooldownWait > MAX_INLINE_COOLDOWN_WAIT_MS) {
                // 冷却还没结束就快速失败：等待留给任务中心，别把当前请求拖到调用方超时。
                const seconds = Math.ceil(cooldownWait / 1000)
                throw new RetryableError(
                    `Pixiv 接口限流冷却中，请 ${String(seconds)} 秒后重试`,
                    0,
                    true,
                )
            }
            const wait = Math.min(
                MAX_RATE_LIMIT_WAIT_MS,
                Math.max(intervalWait, cooldownWait, adaptiveWait),
            )
            if (wait > 0) {
                // 等待也要能被取消：否则前端超时/用户取消后，请求仍占着连接睡觉。
                await this.waitAbortable(wait, signal)
            }
            this.lastRequestAt = this.now()
        } finally {
            release()
        }
    }

    /**
     * 构造请求头，包含官方客户端标识与 Bearer 令牌。
     *
     * @returns 请求头
     */
    private headers(): Record<string, string> {
        return {
            ...pixivAppHeaders({ now: this.now() }),
            authorization: `Bearer ${this.accessToken}`,
        }
    }

    /**
     * 申请一个并发请求名额，超过上限时排队。
     *
     * 名额在释放时直接移交给等待者，不做「先减后加」，避免多个并发者同时看到空位超限。
     *
     * @param signal 可选取消信号，排队期间可被打断
     * @returns 释放函数
     */
    private async acquireRequestSlot(signal?: AbortSignal | null): Promise<() => void> {
        if (signal?.aborted === true) {
            throw new DOMException('已取消', 'AbortError')
        }
        if (this.activeRequests < this.maxConcurrentRequests) {
            this.activeRequests += 1
            return () => this.releaseRequestSlot()
        }
        await new Promise<void>((resolve, reject) => {
            const grant = (): void => {
                signal?.removeEventListener('abort', onAbort)
                resolve()
            }
            const onAbort = (): void => {
                const index = this.requestWaiters.indexOf(grant)
                if (index >= 0) {
                    this.requestWaiters.splice(index, 1)
                }
                reject(new DOMException('已取消', 'AbortError'))
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            this.requestWaiters.push(grant)
        })
        // 名额已由释放方转交，计数保持不变。
        return () => this.releaseRequestSlot()
    }

    /**
     * 释放并发请求名额：有等待者直接移交，否则递减计数。
     *
     * @returns 无
     */
    private releaseRequestSlot(): void {
        const next = this.requestWaiters.shift()
        if (next) {
            next()
            return
        }
        this.activeRequests = Math.max(0, this.activeRequests - 1)
    }

    /**
     * 合并同键在途只读请求；请求结束后移除登记，后续调用重新回源。
     *
     * @typeParam T 结果类型
     * @param key 请求键（须包含全部参数）
     * @param load 实际加载函数
     * @returns 共享的结果 Promise
     */
    private coalesceRead<T>(key: string, load: () => Promise<T>): Promise<T> {
        const existing = this.inflightReads.get(key) as Promise<T> | undefined
        if (existing) {
            return existing
        }
        const pending = load().finally(() => {
            if (this.inflightReads.get(key) === pending) {
                this.inflightReads.delete(key)
            }
        })
        this.inflightReads.set(key, pending)
        return pending
    }

    /**
     * 发起一次带限流与超时的请求。
     *
     * @param path 路径（可带查询串）
     * @param init 请求方法与请求体
     * @returns 响应
     * @throws {AppError} 网络失败或超时时抛出
     */
    private async send(
        path: string,
        init: RequestInit = {},
        options: { omitAuth?: boolean } = {},
    ): Promise<Response> {
        // 并发请求按序预约时间槽：临界区串行，避免同时读到同一 lastRequestAt 后一起发出（PIX-07）。
        await this.reserveRequestSlot(init.signal)
        const fetchImpl = this.fetchImpl ?? this.fetchFactory()
        // 只有特辑文章走绝对地址；其它路径仍拼 API 基地址，避免调用点自建 URL。
        const target = path.startsWith('https://') ? path : `${this.baseUrl}${path}`
        const baseHeaders = this.headers()
        if (options.omitAuth === true) {
            // 特辑文章在 www.pixiv.net 上，不应携带 app-api 的 Bearer 令牌（PIX-18）。
            delete baseHeaders.authorization
        }
        try {
            return await fetchImpl(target, {
                ...init,
                headers: { ...baseHeaders, ...(init.headers as Record<string, string>) },
                // 调用方取消（如请求信封中止）与固定超时任一触发都中止本次请求。
                signal: AbortSignal.any(
                    [init.signal ?? undefined, AbortSignal.timeout(this.timeoutMs)].filter(
                        (signal): signal is AbortSignal => signal != null,
                    ),
                ),
            })
        } catch (error) {
            if (error instanceof AppError) {
                throw error
            }
            const message = error instanceof Error ? error.message : String(error)
            throw new RetryableError(`Pixiv 请求失败：${message}`)
        }
    }

    /**
     * 尝试用刷新令牌换新访问令牌。
     *
     * 续期回调抛出的「刷新令牌无效」（BAD_REQUEST）统一归一成 UNAUTHORIZED；
     * 网络失败、限流等上游问题保持原错误，不能被当成登录失效。
     *
     *  新访问令牌；无法续期时为 null
     *  {AppError} 刷新令牌失效或上游暂时不可用时抛出
     */
    private async renewAccessToken(): Promise<string | null> {
        if (!this.onUnauthorized) {
            return null
        }
        try {
            return await this.onUnauthorized()
        } catch (error) {
            if (error instanceof AppError && error.code === 'BAD_REQUEST') {
                throw new AppError('UNAUTHORIZED', 'Pixiv 登录已失效，请重新登录')
            }
            throw error
        }
    }

    /**
     * 发起限流请求，遇到 429/5xx 或网络失败退避重试、遇到 401 尝试续期一次。
     *
     * @param path 路径
     * @param init 请求方法与请求体
     * @returns 成功响应
     * @throws {AppError} 鉴权失败或重试耗尽时抛出
     */
    private async request(
        path: string,
        init: RequestInit = {},
        options: { retryable?: boolean; omitAuth?: boolean } = {},
    ): Promise<Response> {
        const release = await this.acquireRequestSlot(init.signal ?? null)
        try {
            return await this.runRequest(path, init, options)
        } finally {
            release()
        }
    }

    /**
     * 在并发名额内执行请求重试、续期与状态分类。
     *
     * @param path 路径
     * @param init 请求方法与请求体
     * @param options 重试与鉴权选项
     * @returns 成功响应
     * @throws {AppError} 鉴权失败或重试耗尽时抛出
     */
    private async runRequest(
        path: string,
        init: RequestInit,
        options: { retryable?: boolean; omitAuth?: boolean },
    ): Promise<Response> {
        let renewed = false
        for (;;) {
            const response = await pRetry(
                async () => {
                    const current = await this.send(path, init, options)
                    if (current.status === 429 || current.status === 403 || current.status >= 500) {
                        // 准备重试/丢弃的响应体必须排空或取消，避免占用底层连接。
                        const discard = async (): Promise<void> => {
                            await current.body?.cancel().catch(() => undefined)
                        }
                        const retryAfter = Number(current.headers.get('retry-after') ?? 0)
                        if (current.status === 429) {
                            await discard()
                            const waitMs = this.registerRateLimit(
                                retryAfter > 0 ? retryAfter * 1000 : 0,
                            )
                            // 被限流说明当前节奏太快：后续请求临时拉开间隔，避免反复撞墙。
                            this.adaptiveIntervalMs = Math.min(
                                MAX_ADAPTIVE_INTERVAL_MS,
                                Math.max(2_000, this.adaptiveIntervalMs * 2),
                            )
                            throw new RetryableError(`Pixiv 请求被限流：HTTP 429`, waitMs, true)
                        }
                        if (current.status === 403) {
                            // 只有带了限流迹象的 403 才在请求内重试；其余交给外层判续期。
                            const remaining = current.headers.get('x-ratelimit-remaining')
                            if (retryAfter > 0 || remaining === '0') {
                                await discard()
                                const waitMs = this.registerRateLimit(
                                    retryAfter > 0 ? retryAfter * 1000 : 0,
                                )
                                this.adaptiveIntervalMs = Math.min(
                                    MAX_ADAPTIVE_INTERVAL_MS,
                                    Math.max(2_000, this.adaptiveIntervalMs * 2),
                                )
                                throw new RetryableError('Pixiv 请求被限流：HTTP 403', waitMs, true)
                            }
                            return current
                        }
                        await discard()
                        throw new RetryableError(
                            `Pixiv 请求失败：HTTP ${String(current.status)}`,
                            retryAfter * 1000,
                        )
                    }
                    // 成功响应说明限流窗口已经过去，逐步恢复正常的请求节奏。
                    this.rateLimitStrikes = 0
                    this.adaptiveIntervalMs = Math.max(0, this.adaptiveIntervalMs - 50)
                    // 主动预防：剩余配额见底前先放慢，而不是等撞上 429 才退避。
                    this.paceByRemainingQuota(current.headers.get('x-ratelimit-remaining'))
                    return current
                },
                {
                    // 非幂等写入（评论/关注/收藏）禁用自动重试，避免服务端已执行后重复执行（PIX-06）。
                    retries: options.retryable === false ? 0 : this.maxRetries,
                    // 退避统一由 onFailedAttempt 处理，关闭 p-retry 自带延迟。
                    minTimeout: 0,
                    factor: 1,
                    signal: init.signal ?? undefined,
                    shouldRetry: ({ error }) => error instanceof RetryableError,
                    onFailedAttempt: async ({ error, attemptNumber, retriesLeft }) => {
                        if (!(error instanceof RetryableError) || retriesLeft <= 0) {
                            return
                        }
                        // 限流等待已写入进程级冷却，下一次 send 会统一等待，避免重复睡两遍。
                        if (error.rateLimited) {
                            return
                        }
                        await this.waitAbortable(
                            error.retryAfterMs > 0
                                ? error.retryAfterMs
                                : this.minIntervalMs * attemptNumber,
                            init.signal,
                        )
                    },
                },
            )
            if (response.status === 401 && !renewed && this.onUnauthorized) {
                renewed = true
                const next = await this.renewAccessToken()
                if (next) {
                    this.accessToken = next
                    continue
                }
            }
            if (response.status === 401) {
                // 认证失效是终态：必须让上层直接失败并提示重新登录，不能计入熔断计数。
                throw new AppError('UNAUTHORIZED', 'Pixiv 登录已失效，请重新登录')
            }
            if (response.status === 403) {
                // 403 有三种来源：登录失效、风控/限流，以及「无权访问」（私密作品、R18 限制）。
                // 带限流头的已在请求内重试；这里按响应体语义再分一次类：
                // 明确写着「无权」的响应不再续期、也不触发全局冷却——否则一次无权限访问
                // 会把整个客户端拖进长冷却，后续正常请求全被误判成限流。
                const kind = await this.peekForbiddenKind(response)
                if (kind === 'permission') {
                    throw new AppError('NOT_FOUND', 'Pixiv 内容无权访问或已删除')
                }
                if (kind === 'rate-limit') {
                    const waitMs = this.registerRateLimit(0)
                    this.adaptiveIntervalMs = Math.min(MAX_ADAPTIVE_INTERVAL_MS, 4_000)
                    throw new RetryableError('Pixiv 请求被拒绝：HTTP 403', waitMs, true)
                }
                // 语义不明（空响应体、非 JSON）时按原逻辑处理：先试续期，
                // 续期后仍被拒就当风控——保守口径优先。
                if (!renewed && this.onUnauthorized) {
                    renewed = true
                    const next = await this.renewAccessToken()
                    if (next) {
                        this.accessToken = next
                        continue
                    }
                }
                if (renewed) {
                    // 凭证刚续期仍被拒绝：这是上游风控而不是登录问题，按长冷却重试。
                    const waitMs = this.registerRateLimit(0)
                    this.adaptiveIntervalMs = Math.min(MAX_ADAPTIVE_INTERVAL_MS, 4_000)
                    throw new RetryableError('Pixiv 请求被拒绝：HTTP 403', waitMs, true)
                }
                throw new AppError('UNAUTHORIZED', 'Pixiv 登录已失效，请重新登录')
            }
            if (response.status === 400) {
                // Pixiv 用 400 + 响应体错误码表达两类情况：
                // error=invalid_grant/invalid_request 表示令牌失效（OAuth），
                // error=Limit 表示限流。按状态码一刀切会把这两种当成不可恢复失败。
                const code = await this.peekErrorCode(response)
                if (code === 'OAuth' || code.startsWith('invalid_')) {
                    if (!renewed && this.onUnauthorized) {
                        renewed = true
                        const next = await this.renewAccessToken()
                        if (next) {
                            this.accessToken = next
                            continue
                        }
                    }
                    throw new AppError('UNAUTHORIZED', 'Pixiv 登录已失效，请重新登录')
                }
                if (code === 'Limit') {
                    // Retry-After 的单位是秒，registerRateLimit 收的是毫秒。
                    const retryAfterSeconds = Number(response.headers.get('retry-after') ?? 0)
                    const waitMs = this.registerRateLimit(
                        Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
                            ? retryAfterSeconds * 1000
                            : 0,
                    )
                    throw new RetryableError('Pixiv 接口限流：HTTP 400 Limit', waitMs, true)
                }
                throw new AppError('BAD_REQUEST', 'Pixiv 请求参数被上游拒绝')
            }
            if (response.status === 404) {
                // 这条 404 覆盖作品、作者与图片等多类端点，文案不能只写作品。
                throw new AppError('NOT_FOUND', 'Pixiv 请求的内容不存在或已删除')
            }
            if (!response.ok) {
                throw new AppError('UNAVAILABLE', `Pixiv 请求失败：HTTP ${String(response.status)}`)
            }
            return response
        }
    }

    /**
     * 读取错误响应体里的错误码，不消耗正文。
     *
     * 优先读 JSON 的 `error` 字段；Pixiv 的 OAuth 错误也可能是
     *「OAuth」常量字符串或 `invalid_grant` 一类标准值。
     *
     * @param response 错误响应
     * @returns 错误码；无法解析时返回空字符串
     */
    private async peekErrorCode(response: Response): Promise<string> {
        try {
            const text = (await response.clone().text()).slice(0, 2048)
            try {
                const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
                const value = parsed.error ?? parsed.message
                return typeof value === 'string' ? value : ''
            } catch {
                return text.includes('OAuth') ? 'OAuth' : ''
            }
        } catch {
            return ''
        }
    }

    /**
     * 判定 403 的语义：风控限流、无权访问，还是无法判断。
     *
     * 上游风控与「无权访问」都返回 403，但处置完全不同：前者要退避并全局冷却，
     * 后者只能记一次失败——否则一次私密作品的访问会把客户端拖进长冷却。
     *
     * @param response 403 响应
     * @returns 403 的语义分类
     */
    private async peekForbiddenKind(
        response: Response,
    ): Promise<'permission' | 'rate-limit' | 'unknown'> {
        let text = ''
        try {
            text = (await response.clone().text()).slice(0, 2048)
        } catch {
            return 'unknown'
        }
        let reason = ''
        let message = ''
        try {
            const parsed = JSON.parse(text) as { error?: unknown; message?: unknown }
            const error = parsed.error
            if (typeof error === 'object' && error !== null) {
                const record = error as Record<string, unknown>
                reason = typeof record['reason'] === 'string' ? record['reason'] : ''
                message = typeof record['message'] === 'string' ? record['message'] : ''
            }
            if (reason.length === 0 && typeof parsed.message === 'string') {
                message = parsed.message
            }
        } catch {
            return 'unknown'
        }
        const haystack = `${reason} ${message}`
        if (RATE_LIMIT_REASON_PATTERN.test(haystack)) {
            return 'rate-limit'
        }
        if (PERMISSION_REASON_PATTERN.test(haystack)) {
            return 'permission'
        }
        return 'unknown'
    }

    /**
     * 读取插画节点中的缩略图地址。
     *
     * 列表页只有 `image_urls`，详情页两处都可能出现；优先 `large`（约 1200px 长边），
     * 高分屏下 3:4 卡片的 540px `medium` 会被放大到明显发糊。`medium` 与
     * `square_medium` 只在 `large` 缺失时逐级兜底。
     *
     * @param illust 插画节点
     * @returns 缩略图地址
     */
    private thumbOf(illust: RawIllust): string | null {
        const urls = illust.meta_pages?.[0]?.image_urls ?? illust.image_urls
        const cover = urls?.large ?? urls?.medium ?? urls?.square_medium
        if (typeof cover === 'string') {
            return cover
        }
        // 详情响应里单页作品可能只有 meta_single_page，缺这一支封面会退化成空。
        const single = illust.meta_single_page?.large_image_url
        return typeof single === 'string' && single.length > 0 ? single : null
    }

    /**
     * 将插画响应节点转换为插画详情。
     *
     * @param illust 插画响应节点
     * @param fallbackId 响应缺少 ID 时使用的回退值
     * @returns 插画详情
     * @throws {AppError} 分页或标签结构非法时抛出
     */
    private toIllustDetail(illust: RawIllust, fallbackId: string): PixivIllustDetail {
        // 分页与标签都是数组结构：上游偶发返回对象时 map 会直接抛 TypeError，
        // 这里提前判定并归一成可重试错误，避免整条同步链路崩在 500 上。
        if (!isOptionalArray(illust.meta_pages) || !isOptionalArray(illust.tags)) {
            throw new AppError('UNAVAILABLE', 'Pixiv 响应格式异常')
        }
        const pages = illust.meta_pages ?? []
        const urls = pages
            .map((page) => page.image_urls?.original)
            .filter((url): url is string => typeof url === 'string')
        if (urls.length === 0) {
            /*
             * 单页作品在详情响应里 meta_pages 为空，原图地址只有 meta_single_page；
             * 漏掉这一支会让单页作品永远被判定「缺分页原图」，每轮同步都重新拉详情，
             * 也让原图下载直接以「没有可下载的分页地址」失败。
             */
            const single = illust.meta_single_page?.original_image_url
            if (typeof single === 'string' && single.length > 0) {
                urls.push(single)
            } else if (typeof illust.image_urls?.original === 'string') {
                urls.push(illust.image_urls.original)
            }
        }
        const avatar =
            illust.user?.profile_image_urls?.px_170x170 ?? illust.user?.profile_image_urls?.medium
        return {
            id: illust.id === undefined || illust.id === null ? fallbackId : textValue(illust.id),
            title: textValue(illust.title),
            userName: textValue(illust.user?.name),
            // 上游 user.id 可能是数字也可能是字符串：只认字符串会让新同步的作品全部丢作者 ID。
            userId: normalizeId(illust.user?.id),
            authorAvatarUrl: typeof avatar === 'string' && avatar.length > 0 ? avatar : null,
            pageCount: Number(illust.page_count ?? urls.length),
            urls,
            thumbUrl: this.thumbOf(illust),
            tags: (illust.tags ?? [])
                .map((tag) => tag.name)
                .filter((name): name is string => typeof name === 'string'),
            translatedTags: (illust.tags ?? [])
                .map((tag) => tag.translated_name)
                .filter((name): name is string => typeof name === 'string'),
            isUgoira: illust.type === 'ugoira',
            // 列表与详情都会带首图尺寸；缺失时保持 null，界面回落到 3:4。
            width: positiveOrNull(illust.width),
            height: positiveOrNull(illust.height),
            illustType:
                illust.type === 'manga' || illust.type === 'ugoira' ? illust.type : 'illust',
            createDate: typeof illust.create_date === 'string' ? illust.create_date : null,
            xRestrict: illust.x_restrict === 1 ? 1 : illust.x_restrict === 2 ? 2 : (0 as const),
            sanityLevel: countOf(illust.sanity_level) || 1,
            aiType: illust.illust_ai_type === 2 ? 2 : illust.illust_ai_type === 1 ? 1 : 0,
            stats: {
                views: countOf(illust.total_view),
                bookmarks: countOf(illust.total_bookmarks),
                comments: countOf(illust.comment_count),
            },
            description: typeof illust.description === 'string' ? illust.description : '',
            series: seriesOf(illust.series),
        }
    }

    /**
     * 解析响应体 JSON。
     *
     * 代理拦截页或截断响应会返回 HTML，必须转成明确的可重试错误。
     *
     * @param response 响应
     * @returns 解析后的载荷
     * @throws {AppError} 响应体不是合法 JSON 或不是对象时抛出
     */
    private async readJson<T>(response: Response): Promise<T> {
        let payload: unknown
        try {
            // 先按字节上限读取文本（拒绝超大/异常响应），大文本交由一次性 worker 解析，
            // 避免几 MB 的列表 JSON 在主进程主线程上同步解析卡住 IPC 与动画。
            const text = await readResponseTextLimited(response)
            payload = await parseJsonText(text)
        } catch {
            throw new AppError('UNAVAILABLE', 'Pixiv 响应不是合法 JSON，请检查代理设置')
        }
        // 上游 200 也可能返回数组、字符串或 null（代理拦截页、风控页）：
        // 这类载荷不能当对象用，必须归一成可重试错误，而不是让下游取字段时抛 TypeError。
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
            throw new AppError('UNAVAILABLE', 'Pixiv 响应格式异常')
        }
        return payload as T
    }

    /**
     * 把插画列表响应转换成统一的列表分页。
     *
     * 下一页由 `next_url` 是否存在决定，偏移按 offset + limit 递推，
     * 不解析 `next_url` 里的参数（官方可能改变参数顺序）。
     *
     * @param payload 列表响应
     * @param offset 本次请求的偏移
     * @param limit 本次请求的单页数量
     * @returns 插画列表分页
     * @throws {AppError} 列表结构非法时抛出
     */
    private readIllustList(
        payload: RawIllustListPayload,
        offset: number,
        limit: number,
        preferReturnedCount = false,
    ): PixivIllustListPage {
        if (!isOptionalArray(payload.illusts)) {
            throw new AppError('UNAVAILABLE', 'Pixiv 响应格式异常')
        }
        const illusts = (payload.illusts ?? []).map((illust) => this.toIllustDetail(illust, ''))
        return {
            illusts,
            nextOffset: nextOffsetOf(
                payload.next_url,
                offset,
                preferReturnedCount && illusts.length > 0 ? illusts.length : limit,
            ),
        }
    }

    /**
     * 获取插画详情。
     *
     * @param illustId 插画 ID
     * @returns 插画详情
     * @throws {AppError} 作品不存在时为 `NOT_FOUND`；响应体异常时为可重试的 `UNAVAILABLE`
     */
    async illustDetail(illustId: string, signal?: AbortSignal): Promise<PixivIllustDetail> {
        // 带取消信号的调用不合并：跟随者不能被单个调用方的取消连带打断。
        if (signal) {
            return this.loadIllustDetail(illustId, signal)
        }
        return this.coalesceRead(`illustDetail:${illustId}`, () => this.loadIllustDetail(illustId))
    }

    /**
     * 实际读取插画详情。
     *
     * @param illustId 插画 ID
     * @param signal 取消信号
     * @returns 插画详情
     * @throws {AppError} 作品不存在时为 `NOT_FOUND`；响应体异常时为可重试的 `UNAVAILABLE`
     */
    private async loadIllustDetail(
        illustId: string,
        signal?: AbortSignal,
    ): Promise<PixivIllustDetail> {
        const response = await this.request(
            `/v1/illust/detail?filter=for_android&illust_id=${encodeURIComponent(illustId)}`,
            signal ? { signal } : {},
        )
        const payload = await this.readJson<{ illust?: RawIllust }>(response)
        const illust = payload.illust
        if (!illust) {
            // 200 但缺 illust 多为代理拦截页或上游异常，按可重试处理，不能当成作品已删除。
            throw new AppError('UNAVAILABLE', 'Pixiv 响应缺少作品数据')
        }
        return this.toIllustDetail(illust, illustId)
    }

    /**
     * 分页获取当前账号的公开收藏。
     *
     * 官方端点为 `/v1/user/bookmarks/illust`，必须带 `user_id`；
     * 缺少用户 ID 时抛出明确错误而不是发出必然 404 的请求。
     *
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 未绑定用户 ID、鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async bookmarks(
        offset = 0,
        limit = 30,
        restrict: 'public' | 'private' = 'public',
        tag?: string,
    ): Promise<PixivBookmarksPage> {
        const userId = this.currentUserId()
        if (!userId) {
            throw new AppError('UNAVAILABLE', '缺少 Pixiv 用户 ID，请重新登录')
        }
        // 与 PixEZ 的 getBookmarksIllust 对齐：该端点只认 user_id / restrict / tag / offset，
        // 不携带 limit（上游按默认页长返回，next_url 里给出下一页偏移）。
        const query = new URLSearchParams({
            user_id: userId,
            restrict,
            filter: 'for_android',
            offset: String(offset),
        })
        if (tag !== undefined && tag.length > 0) {
            query.set('tag', tag)
        }
        const response = await this.request(`/v1/user/bookmarks/illust?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit, true)
    }

    /**
     * 分页读取关注中的作者。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    async following(offset = 0, limit = 30): Promise<PixivUserListPage> {
        return this.readUserList('/v1/user/following', offset, limit)
    }

    /**
     * 分页读取粉丝。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    async followers(offset = 0, limit = 30): Promise<PixivUserListPage> {
        return this.readUserList('/v1/user/follower', offset, limit)
    }

    /**
     * 读取关注/粉丝列表的公共实现。
     *
     * @param path 端点路径
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    private async readUserList(
        path: string,
        offset: number,
        limit: number,
    ): Promise<PixivUserListPage> {
        const userId = this.currentUserId()
        if (!userId) {
            throw new AppError('UNAVAILABLE', '缺少 Pixiv 用户 ID，请重新登录')
        }
        // 与 PixEZ 的 getUserFollowing / getFollowUser 对齐：不携带 limit。
        const query = new URLSearchParams({
            user_id: userId,
            restrict: 'public',
            filter: 'for_android',
            offset: String(offset),
        })
        const response = await this.request(`${path}?${query.toString()}`)
        const payload = await this.readJson<{
            users?: readonly RawUser[]
            user_previews?: readonly { readonly user?: RawUser }[]
            next_url?: unknown
        }>(response)
        // 上游真实返回 user_previews（每个元素包一层 user）；旧夹具与个别端点用 users，二者都兼容。
        const previews = Array.isArray(payload.user_previews) ? payload.user_previews : []
        const rawUsers =
            previews.length > 0
                ? previews.flatMap((item) => (item.user ? [item.user] : []))
                : ((payload.users ?? []) as readonly RawUser[])
        const users = rawUsers.map((user): PixivUserBrief => toUserBrief(user))
        return {
            users,
            nextOffset: nextOffsetOf(
                payload.next_url,
                offset,
                users.length > 0 ? users.length : limit,
            ),
        }
    }

    /**
     * 读取用户列表的通用实现。
     *
     * @param path 端点路径
     * @param params 固定查询参数
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    private async readUsers(
        path: string,
        params: Record<string, string>,
        offset: number,
        limit: number,
    ): Promise<PixivUserListPage> {
        const query = new URLSearchParams({
            ...params,
            filter: 'for_android',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`${path}?${query.toString()}`)
        const payload = await this.readJson<{
            users?: readonly RawUser[]
            next_url?: unknown
        }>(response)
        const users = (payload.users ?? []).map((user): PixivUserBrief => toUserBrief(user))
        const hasNext = typeof payload.next_url === 'string' && payload.next_url.length > 0
        return { users, nextOffset: hasNext ? offset + limit : null }
    }

    /**
     * 读取上游推荐的画师。
     *
     * 官方端点 `/v1/user/recommended`，需要登录。上游实际返回
     * `user_previews: [{ user, illusts }]`，搜索/相关画师端点才返回 `users`，
     * 两种结构都兼容，避免推荐用户列表永远为空。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    async usersRecommended(offset = 0, limit = 30): Promise<PixivUserListPage> {
        const query = new URLSearchParams({
            filter: 'for_android',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v1/user/recommended?${query.toString()}`)
        const payload = await this.readJson<{
            users?: readonly RawUser[]
            user_previews?: readonly { readonly user?: RawUser }[]
            next_url?: unknown
        }>(response)
        const rawUsers =
            payload.users ??
            (payload.user_previews ?? [])
                .map((preview) => preview.user)
                .filter((user): user is RawUser => user !== undefined && user !== null)
        const users = rawUsers.map((user): PixivUserBrief => toUserBrief(user))
        const hasNext = typeof payload.next_url === 'string' && payload.next_url.length > 0
        return { users, nextOffset: hasNext ? offset + limit : null }
    }

    /**
     * 读取与指定画师相似的画师。
     *
     * 官方端点 `/v1/user/related`，需要登录。
     *
     * @param userId 种子画师 ID
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    async userRelated(userId: string, offset = 0, limit = 30): Promise<PixivUserListPage> {
        return this.readUsers('/v1/user/related', { seed_user_id: userId }, offset, limit)
    }

    /**
     * 按关键词搜索画师。
     *
     * 官方端点 `/v1/search/user`，需要登录。
     *
     * @param word 搜索词
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 用户分页
     */
    async searchUser(word: string, offset = 0, limit = 30): Promise<PixivUserListPage> {
        return this.readUsers('/v1/search/user', { word }, offset, limit)
    }

    /**
     * 读取作品评论。
     *
     * 官方端点 `/v3/illust/comments`，响应为 `{ comments, next_url }`。
     *
     * @param illustId 作品 ID
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 评论分页
     */
    async comments(illustId: string, offset = 0, limit = 30): Promise<PixivCommentPage> {
        return this.readComments('/v3/illust/comments', { illust_id: illustId }, offset, limit)
    }

    /**
     * 读取某条评论的回复。
     *
     * 官方端点 `/v2/illust/comment/replies`。
     *
     * @param commentId 父评论 ID
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 评论分页
     */
    async commentReplies(commentId: string, offset = 0, limit = 30): Promise<PixivCommentPage> {
        return this.readComments(
            '/v2/illust/comment/replies',
            { comment_id: commentId },
            offset,
            limit,
        )
    }

    /**
     * 读取评论的通用实现。
     *
     * @param path 端点路径
     * @param params 固定查询参数
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 评论分页
     */
    private async readComments(
        path: string,
        params: Record<string, string>,
        offset: number,
        limit: number,
    ): Promise<PixivCommentPage> {
        const query = new URLSearchParams({
            ...params,
            filter: 'for_android',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`${path}?${query.toString()}`)
        const payload = await this.readJson<{
            comments?: readonly {
                readonly id?: unknown
                readonly comment?: unknown
                readonly user?: RawUser
                readonly parent_comment?: { readonly id?: unknown }
                readonly created_at?: unknown
                readonly has_replies?: unknown
            }[]
            next_url?: unknown
        }>(response)
        const comments = (payload.comments ?? []).map((entry): PixivComment => {
            const avatar =
                entry.user?.profile_image_urls?.px_170x170 ?? entry.user?.profile_image_urls?.medium
            return {
                id: normalizeId(entry.id) ?? '',
                content: typeof entry.comment === 'string' ? entry.comment : '',
                userId: normalizeId(entry.user?.id) ?? '',
                userName: typeof entry.user?.name === 'string' ? entry.user.name : '',
                avatarUrl: typeof avatar === 'string' ? avatar : null,
                parentCommentId: normalizeId(entry.parent_comment?.id) ?? null,
                created: typeof entry.created_at === 'string' ? entry.created_at : '',
                hasReplies: entry.has_replies === true,
            }
        })
        const hasNext = typeof payload.next_url === 'string' && payload.next_url.length > 0
        return { comments, nextOffset: hasNext ? offset + limit : null }
    }

    /**
     * 发表评论或回复。
     *
     * 官方端点 `/v1/illust/comment/add`；回复时带 `parent_comment_id`。
     *
     * @param illustId 作品 ID
     * @param comment 评论正文
     * @param parentCommentId 回复的父评论 ID；顶层评论省略
     * @returns 新评论 ID 与时间
     * @throws {AppError} 未登录、限流或上游拒绝时抛出
     */
    async addComment(
        illustId: string,
        comment: string,
        parentCommentId?: string,
    ): Promise<{ id: string; created: string }> {
        const body = new URLSearchParams({ illust_id: illustId, comment })
        if (parentCommentId !== undefined && parentCommentId.length > 0) {
            body.set('parent_comment_id', parentCommentId)
        }
        const response = await this.request(
            '/v1/illust/comment/add',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString(),
            },
            { retryable: false },
        )
        const payload = await response.json().catch(() => ({}))
        const created = (payload as { comment?: { id?: unknown; created_at?: unknown } }).comment
        return {
            id: normalizeId(created?.id) ?? '',
            created: typeof created?.created_at === 'string' ? created.created_at : '',
        }
    }

    /**
     * 读取官方特辑。
     *
     * 官方端点 `/v1/spotlight/articles`。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 特辑分页
     */
    async spotlight(offset = 0, limit = 30): Promise<PixivSpotlightPage> {
        const query = new URLSearchParams({
            filter: 'for_android',
            category: 'all',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v1/spotlight/articles?${query.toString()}`)
        const payload = await this.readJson<{
            spotlight_articles?: readonly {
                readonly id?: unknown
                readonly title?: unknown
                readonly thumbnail?: unknown
                readonly article_url?: unknown
                readonly publish_date?: unknown
            }[]
            next_url?: unknown
        }>(response)
        const items = (payload.spotlight_articles ?? []).map((entry): PixivSpotlightItem => ({
            id: normalizeId(entry.id) ?? '',
            title: typeof entry.title === 'string' ? entry.title : '',
            thumbnail: typeof entry.thumbnail === 'string' ? entry.thumbnail : null,
            articleUrl: typeof entry.article_url === 'string' ? entry.article_url : '',
            publishDate: typeof entry.publish_date === 'string' ? entry.publish_date : '',
        }))
        const hasNext = typeof payload.next_url === 'string' && payload.next_url.length > 0
        return { items, nextOffset: hasNext ? offset + limit : null }
    }

    /**
     * 按受限地址抓取官方特辑文章 HTML。
     *
     * 只接受 `www.pixiv.net/spotlight/` 下的 https 地址；响应必须是 HTML 且不超过
     * 长度上限，避免把超大页面读进内存。网络与状态码错误沿用客户端统一映射。
     *
     * @param url 特辑文章地址
     * @returns 页面 HTML
     * @throws {AppError} 地址非法时为 BAD_REQUEST；非 200、非 HTML 或体积超限时为 UNAVAILABLE
     */
    async fetchArticleHtml(url: string): Promise<string> {
        const target = assertSpotlightArticleUrl(url)
        const response = await this.request(
            target,
            {
                headers: {
                    accept: 'text/html,application/xhtml+xml',
                    referer: 'https://www.pixiv.net/',
                },
            },
            { omitAuth: true },
        )
        const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
        if (!contentType.includes('text/html')) {
            throw new AppError('UNAVAILABLE', '特辑文章返回的不是网页内容')
        }
        const declared = Number(response.headers.get('content-length') ?? 0)
        if (Number.isFinite(declared) && declared > MAX_SPOTLIGHT_HTML_CHARS) {
            throw new AppError('UNAVAILABLE', '特辑文章页面过大，无法在应用内解析')
        }
        const html = await response.text()
        if (html.length > MAX_SPOTLIGHT_HTML_CHARS) {
            throw new AppError('UNAVAILABLE', '特辑文章页面过大，无法在应用内解析')
        }
        return html
    }

    /**
     * 读取当前账号的收藏标签。
     *
     * 官方端点 `/v1/user/bookmark-tags/illust`，需要登录，并且必须带本人
     * `user_id` 与 `restrict`：只传 `publicity` 时上游返回空列表，
     * 「我的」收藏标签筛选条会一直是空的。
     *
     * @returns 收藏标签列表
     */
    async bookmarkTags(): Promise<PixivBookmarkTag[]> {
        const userId = this.currentUserId()
        if (userId === null) {
            throw new AppError('UNAUTHORIZED', '缺少账号信息，请重新登录 Pixiv')
        }
        const query = new URLSearchParams({ user_id: userId, restrict: 'public' })
        const response = await this.request(`/v1/user/bookmark-tags/illust?${query.toString()}`)
        const payload = await this.readJson<{
            bookmark_tags?: readonly { readonly name?: unknown; readonly count?: unknown }[]
        }>(response)
        return (payload.bookmark_tags ?? [])
            .map((entry): PixivBookmarkTag => ({
                name: typeof entry.name === 'string' ? entry.name : '',
                count: typeof entry.count === 'number' ? entry.count : 0,
            }))
            .filter((entry) => entry.name.length > 0)
    }

    /**
     * 读取作者资料（昵称、账号、自述、头像、关注状态与公开作品总数）。
     *
     * @param userId 作者 ID
     * @returns 作者资料
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应缺少作者数据时抛出
     */
    async userDetail(userId: string): Promise<PixivUserDetail> {
        return this.coalesceRead(`userDetail:${userId}`, () => this.loadUserDetail(userId))
    }

    /**
     * 实际读取作者资料。
     *
     * @param userId 作者 ID
     * @returns 作者资料
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应缺少作者数据时抛出
     */
    private async loadUserDetail(userId: string): Promise<PixivUserDetail> {
        const query = new URLSearchParams({ filter: 'for_android', user_id: userId })
        const response = await this.request(`/v1/user/detail?${query.toString()}`)
        const payload = await this.readJson<{
            user?: RawUser
            profile?: RawUserProfileFields
        }>(response)
        const user = payload.user
        if (!user) {
            // 200 但没有 user 多为代理拦截页，按可重试处理。
            throw new AppError('UNAVAILABLE', 'Pixiv 响应缺少作者数据')
        }
        const avatar = user.profile_image_urls?.px_170x170 ?? user.profile_image_urls?.medium
        // 上游把背景图与统计放在顶层 profile，缺失时按空值处理，不回退旧字段位置。
        const profile = payload.profile
        const cover =
            profile?.background_image_url ?? profile?.image_urls?.big ?? profile?.image_urls?.medium
        const total = optionalCount(profile?.total_illusts) ?? 0
        const followingCount = optionalCount(profile?.total_follow_users)
        const followerCount = optionalCount(
            profile?.total_follower_users ?? profile?.total_follower,
        )
        return {
            userId: normalizeId(user.id) ?? userId,
            userName: textValue(user.name),
            account: typeof user.account === 'string' ? user.account : '',
            comment: typeof user.comment === 'string' ? user.comment : '',
            avatarUrl: typeof avatar === 'string' ? avatar : null,
            coverUrl: typeof cover === 'string' ? cover : null,
            // `is_followed` 缺失表示上游没回答，不能当成「未关注」把本地记录冲掉。
            following: typeof user.is_followed === 'boolean' ? user.is_followed : null,
            totalWorks: total,
            followingCount,
            followerCount,
        }
    }

    /**
     * 分页读取某位作者的作品列表。
     *
     * @param userId 作者 ID
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async userIllusts(userId: string, offset = 0, limit = 30): Promise<PixivIllustListPage> {
        const query = new URLSearchParams({
            filter: 'for_android',
            type: 'illust',
            user_id: userId,
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v1/user/illusts?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit)
    }

    /**
     * 按关键词搜索插画，并带回一份标签译名表供标签资料补全使用。
     *
     * @param options 搜索参数
     * @returns 当页插画、下一页偏移与标签译名
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async searchIllust(options: PixivSearchOptions): Promise<PixivIllustSearchPage> {
        const offset = options.offset ?? 0
        const limit = options.limit ?? 30
        const query = new URLSearchParams({
            filter: 'for_android',
            // 与 PIXEZ getSearchIllust 对齐：普通关键词结果与标签结果合并返回，避免只命中纯标签。
            merge_plain_keyword_results: 'true',
            word: options.word,
            search_target: options.searchTarget ?? 'partial_match_for_tags',
            sort: options.order ?? 'date_desc',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v1/search/illust?${query.toString()}`)
        const payload = await this.readJson<RawSearchPayload>(response)
        return {
            ...this.readIllustList(payload, offset, limit),
            tagTranslations: collectTagTranslations(payload),
        }
    }

    /**
     * 读取标签详情（网页标签详情接口）。
     *
     * 官方网页标签页的图标来自 `/ajax/search/tags/{tag}` 响应里的 `body.pixpedia.image`。
     * 该接口属 www.pixiv.net 公开网页接口，不携带 app-api 的 Bearer 令牌；
     * `pixpedia` 没有配图时 `imageUrl` 为 null，而不是抛错。
     *
     * @param word 标签原文
     * @returns 标签详情（图标、摘要、读法）
     * @throws {AppError} 标签为空时抛出 BAD_REQUEST；上游失败或响应异常时抛出
     */
    async tagDetail(word: string): Promise<PixivTagDetailInfo> {
        const tag = word.trim()
        if (tag.length === 0) {
            throw new AppError('BAD_REQUEST', '标签不能为空')
        }
        return this.coalesceRead(`tagDetail:${tag}`, () => this.loadTagDetail(tag))
    }

    /**
     * 实际读取标签详情。
     *
     * @param tag 去除首尾空白后的标签原文
     * @returns 标签详情
     * @throws {AppError} 上游失败或响应异常时抛出
     */
    private async loadTagDetail(tag: string): Promise<PixivTagDetailInfo> {
        const target = `https://www.pixiv.net/ajax/search/tags/${encodeURIComponent(tag)}`
        const response = await this.request(
            target,
            { headers: pixivWebHeaders({ now: this.now() }) },
            { omitAuth: true },
        )
        const payload = await this.readJson<{
            readonly error?: unknown
            readonly message?: unknown
            readonly body?: unknown
        }>(response)
        const body =
            typeof payload.body === 'object' &&
            payload.body !== null &&
            !Array.isArray(payload.body)
                ? (payload.body as Record<string, unknown>)
                : null
        if (payload.error !== false || body === null) {
            const message = typeof payload.message === 'string' ? payload.message.trim() : ''
            throw new AppError(
                'UNAVAILABLE',
                message.length > 0
                    ? `Pixiv 标签详情读取失败：${message}`
                    : 'Pixiv 标签详情响应异常',
            )
        }
        const pixpedia =
            typeof body['pixpedia'] === 'object' &&
            body['pixpedia'] !== null &&
            !Array.isArray(body['pixpedia'])
                ? (body['pixpedia'] as Record<string, unknown>)
                : {}
        return {
            tag: typeof body['tag'] === 'string' && body['tag'].length > 0 ? body['tag'] : tag,
            abstract: typeof pixpedia['abstract'] === 'string' ? pixpedia['abstract'].trim() : '',
            imageUrl: pixivImageUrlOrNull(pixpedia['image']),
            illustId: normalizeId(pixpedia['id']),
            yomigana: typeof pixpedia['yomigana'] === 'string' ? pixpedia['yomigana'].trim() : '',
        }
    }

    /**
     * 读取输入联想词。
     *
     * 官方端点 `/v2/search/autocomplete`，返回 `search_auto_complete_keywords`；
     * 去空、去重并截断到 10 条，界面直接铺成候选列表。
     *
     * @param word 输入中的关键词
     * @returns 候选词列表
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async searchAutocomplete(word: string): Promise<string[]> {
        const query = new URLSearchParams({
            merge_plain_keyword_results: 'true',
            word,
        })
        const response = await this.request(`/v2/search/autocomplete?${query.toString()}`)
        const payload = await this.readJson<RawAutocompletePayload>(response)
        const words: string[] = []
        const seen = new Set<string>()
        for (const item of payload.search_auto_complete_keywords ?? []) {
            if (typeof item !== 'string') {
                continue
            }
            const text = item.trim()
            if (text.length === 0 || seen.has(text)) {
                continue
            }
            seen.add(text)
            words.push(text)
            if (words.length >= 10) {
                break
            }
        }
        return words
    }

    /**
     * 读取插画热门标签。
     *
     * 官方端点 `/v1/trending-tags/illust`，响应里每项带原文与译名；
     * 译名为空时回退原文，供搜索首页直接铺标签入口。
     *
     * @returns 热门标签列表
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async trendingTags(): Promise<PixivTrendingTagItem[]> {
        const response = await this.request('/v1/trending-tags/illust?filter=for_android')
        const payload = await this.readJson<RawTrendingTagsPayload>(response)
        const items: PixivTrendingTagItem[] = []
        for (const entry of payload.trend_tags ?? []) {
            const tag = typeof entry.tag === 'string' ? entry.tag.trim() : ''
            if (tag.length === 0) {
                continue
            }
            items.push({
                tag,
                translatedName:
                    typeof entry.translated_name === 'string' ? entry.translated_name.trim() : '',
            })
            if (items.length >= 20) {
                break
            }
        }
        return items
    }

    /**
     * 读取关注作者的新作。
     *
     * 官方端点 `/v2/illust/follow`（v1 已不返回新作），需要登录并带 `restrict`；
     * 响应结构与推荐流一致。
     *
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async illustFollow(offset = 0, limit = 30): Promise<PixivIllustListPage> {
        const query = new URLSearchParams({
            restrict: 'public',
            filter: 'for_android',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v2/illust/follow?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit)
    }

    /**
     * 读取在线推荐插画。
     *
     * 官方端点 `/v1/illust/recommended`，返回结构同收藏列表（带 `next_url`），
     * 因此复用 {@link readIllustList} 的映射与翻页判定。
     *
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async illustRecommended(offset = 0, limit = 30): Promise<PixivIllustListPage> {
        const query = new URLSearchParams({
            filter: 'for_android',
            include_ranking_illusts: 'false',
            offset: String(offset),
            limit: String(limit),
        })
        // 带 user_id 才会返回个性化结果；未绑定用户时省略，避免发出必然失败的请求。
        const userId = this.currentUserId()
        if (userId) {
            query.set('user_id', userId)
        }
        const response = await this.request(`/v1/illust/recommended?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit)
    }

    /**
     * 读取插画排行榜。
     *
     * 官方端点 `/v1/illust/ranking`，响应用 `{ illusts, next_url }` 结构，
     * 但列表顺序由榜单决定、偏移语义与作者作品不同，因此仍走统一的列表映射；
     * 上游不返回 `next_url` 时不翻页。
     *
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @param mode 榜单类型（日榜、周榜、月榜等），默认 `day`
     * @param date 榜单日期（YYYY-MM-DD）；省略表示当日
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async illustRanking(
        offset = 0,
        limit = 30,
        mode: PixivRankingMode = 'day',
        date?: string,
    ): Promise<PixivIllustListPage> {
        const query = new URLSearchParams({
            mode,
            filter: 'for_android',
            offset: String(offset),
            limit: String(limit),
        })
        if (date !== undefined && date.length > 0) {
            query.set('date', date)
        }
        const response = await this.request(`/v1/illust/ranking?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit)
    }

    /**
     * 读取最新插画。
     *
     * 官方端点 `/v1/illust/new`，响应同样是 `{ illusts }`；
     * 上游通常不返回 `next_url`，此时 {@link readIllustList} 会给出 `nextOffset: null`，即不翻页。
     *
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async illustNew(offset = 0, limit = 30): Promise<PixivIllustListPage> {
        const query = new URLSearchParams({
            filter: 'for_android',
            content_type: 'illust',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v1/illust/new?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit)
    }

    /**
     * 读取与指定作品相关的插画。
     *
     * 官方端点 `/v2/illust/related`，响应用 `{ illusts, next_url }` 结构，
     * 与其它列表共用映射与翻页判定；未登录时上游返回 401。
     *
     * @param illustId 作品 ID
     * @param offset 起始偏移，默认 0
     * @param limit 单页数量，默认 30
     * @returns 当页插画与下一页偏移
     * @throws {AppError} 鉴权失败、限流重试耗尽或响应异常时抛出
     */
    async relatedIllusts(illustId: string, offset = 0, limit = 30): Promise<PixivIllustListPage> {
        const query = new URLSearchParams({
            illust_id: illustId,
            filter: 'for_android',
            offset: String(offset),
            limit: String(limit),
        })
        const response = await this.request(`/v2/illust/related?${query.toString()}`)
        const payload = await this.readJson<RawIllustListPayload>(response)
        return this.readIllustList(payload, offset, limit)
    }

    /**
     * 关注或取消关注某位作者。
     *
     * @param userId 作者 ID
     * @param following 目标状态
     * @returns 写入后的关注状态
     * @throws {AppError} 请求失败时抛出
     */
    async followUser(userId: string, following: boolean): Promise<{ following: boolean }> {
        const body = new URLSearchParams({ user_id: userId })
        if (following) {
            // 关注接口必须带 restrict；取消关注没有这个参数。
            body.set('restrict', 'public')
        }
        const response = await this.request(
            following ? '/v1/user/follow/add' : '/v1/user/follow/delete',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString(),
            },
            { retryable: false },
        )
        // 上游会回写真实状态；解析不出时按目标状态收尾。
        const state = await this.readJson<{ is_followed?: unknown }>(response).catch(
            (): { is_followed?: unknown } => ({}),
        )
        const result = typeof state.is_followed === 'boolean' ? state.is_followed : following
        return { following: result }
    }

    /**
     * 读取某件作品的收藏状态。
     *
     * @param illustId 插画 ID
     * @returns 收藏状态
     */
    async bookmarkState(illustId: string): Promise<PixivBookmarkState> {
        return this.coalesceRead(`bookmarkState:${illustId}`, () =>
            this.loadBookmarkState(illustId),
        )
    }

    /**
     * 实际读取收藏状态。
     *
     * @param illustId 插画 ID
     * @returns 收藏状态
     */
    private async loadBookmarkState(illustId: string): Promise<PixivBookmarkState> {
        const response = await this.request(
            `/v2/illust/bookmark/detail?illust_id=${encodeURIComponent(illustId)}`,
        )
        const payload = await this.readJson<{
            bookmark_detail?: { bookmarked?: unknown; restrict?: unknown }
        }>(response)
        const detail = payload.bookmark_detail
        return {
            bookmarked: detail?.bookmarked === true,
            restrict: detail?.restrict === 'private' ? 'private' : 'public',
        }
    }

    /**
     * 收藏或取消收藏作品。
     *
     * @param illustId 插画 ID
     * @param bookmarked 目标状态
     * @param restrict 收藏可见性，默认公开
     * @returns 写入后的收藏状态
     * @throws {AppError} 请求失败时抛出
     */
    async setBookmark(
        illustId: string,
        bookmarked: boolean,
        restrict: 'public' | 'private' = 'public',
    ): Promise<PixivBookmarkState> {
        const path = bookmarked ? '/v2/illust/bookmark/add' : '/v1/illust/bookmark/delete'
        const body = new URLSearchParams({ illust_id: illustId })
        if (bookmarked) {
            body.set('restrict', restrict)
        }
        await this.request(
            path,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString(),
            },
            { retryable: false },
        )
        return { bookmarked, restrict }
    }

    /**
     * 获取动图元数据与帧序列。
     *
     * @param illustId 插画 ID
     * @returns 动图元数据
     * @throws {AppError} 作品不存在或响应缺少动图信息时抛出
     */
    async ugoiraMeta(illustId: string): Promise<PixivUgoiraMeta> {
        return this.coalesceRead(`ugoiraMeta:${illustId}`, () => this.loadUgoiraMeta(illustId))
    }

    /**
     * 实际读取动图元数据。
     *
     * @param illustId 插画 ID
     * @returns 动图元数据
     * @throws {AppError} 作品不存在或响应缺少动图信息时抛出
     */
    private async loadUgoiraMeta(illustId: string): Promise<PixivUgoiraMeta> {
        const response = await this.request(
            `/v1/ugoira/metadata?illust_id=${encodeURIComponent(illustId)}`,
        )
        const payload = await this.readJson<{
            ugoira_metadata?: {
                readonly zip_urls?: { readonly medium?: unknown }
                readonly frames?: readonly { readonly file?: unknown; readonly delay?: unknown }[]
            }
        }>(response)
        const metadata = payload.ugoira_metadata
        if (!metadata || typeof metadata.zip_urls?.medium !== 'string') {
            throw new AppError('NOT_FOUND', 'Pixiv 响应缺少动图信息')
        }
        if (!isOptionalArray(metadata.frames)) {
            throw new AppError('UNAVAILABLE', 'Pixiv 响应格式异常')
        }
        const frames = (metadata.frames ?? [])
            .filter((frame) => typeof frame.file === 'string')
            .map((frame) => ({
                file: String(frame.file),
                delay: Number(frame.delay ?? 0),
            }))
        return { zipUrl: metadata.zip_urls.medium, frames }
    }
}
