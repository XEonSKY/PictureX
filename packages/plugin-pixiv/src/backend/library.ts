import { AppError } from '@picturex/contracts'
import type { AppDatabase } from '@picturex/core/db'
import { linkAuthorIds } from './author-link'
import { PixivClient, type PixivBookmarksPage, type PixivIllustDetail } from './client'
import { ensurePixivCredentials, savePixivCredentials } from './credentials'
import { upsertPixivWork } from './store'

/** 收藏列表单页数量。 */
const PAGE_SIZE = 30

/**
 * 判断取消信号是否已触发。
 *
 * 包成函数而不是直接比较：长循环里 TypeScript 会把 aborted 收窄成 false，
 * 而它实际可能在 await 期间被置位。
 *
 * @param signal 取消信号
 * @returns 已取消时返回 true
 */
function isAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true
}

/** 单次同步最多拉取的页数。 */
const MAX_PAGES = 5

/** 作品缓存的新鲜窗口：24 小时内的完整缓存不再重复 UPSERT，翻页命中整页时提前结束。 */
const FRESH_WINDOW_MS = 24 * 60 * 60 * 1000

/** 收藏资料库同步所需的客户端能力。 */
interface PixivLibraryClient {
    /**
     * 分页获取收藏插画。
     *
     * @param offset 起始偏移
     * @param limit 单页数量
     * @returns 当页插画与下一页偏移
     */
    bookmarks(offset?: number, limit?: number): Promise<PixivBookmarksPage>
}

/** 收藏资料库同步选项。 */
export interface PixivLibraryOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，用于读取刷新 pixiv.json 凭据 */
    readonly dataDir: string
    /** 注入客户端工厂，省略时使用真实 Pixiv 客户端 */
    readonly clientFactory?: (accessToken: string) => PixivLibraryClient
    /** 取消信号：翻页与逐条写入之间检查 */
    readonly signal?: AbortSignal
    /** 暂停等待：任务暂停时挂起，不再继续翻页与写入 */
    readonly waitIfPaused?: () => Promise<void>
    /** 日志；作者 ID 自动关联是 best-effort，失败只记日志不影响同步结果 */
    readonly logger?: {
        /**
         * 警告日志。
         *
         * @param message 日志文本
         * @param meta 附加信息
         * @returns 无
         */
        warn: (message: string, meta?: unknown) => void
    }
}

/** 收藏资料库同步结果。 */
export interface PixivLibraryResult {
    /** 写入或更新的插画数 */
    readonly synced: number
    /** 顺带按昵称唯一匹配自动补出的作者 ID 数量 */
    readonly authorsLinked: number
    /** 因本地已同步且新鲜而跳过的作品数 */
    readonly skipped: number
    /** 整页作品都已同步且新鲜，提前结束翻页 */
    readonly stoppedEarly: boolean
    /** 顺带入库的作者数（按作者 ID 去重） */
    readonly authors: number
    /** 顺带入库的标签数（按原文去重） */
    readonly tags: number
}

/** 收藏资料库列表项。 */
interface PixivIllustRow {
    /** 插画 ID */
    readonly id: string
    /** 标题 */
    readonly title: string
    /** 作者 */
    readonly userName: string
    /** 页数 */
    readonly pageCount: number
    /** 缩略图地址 */
    readonly thumbUrl: string | null
    /** 标签数组 */
    readonly tags: readonly string[]
}

/** 收藏资料库分页结果。 */
export interface PixivIllustPage {
    /** 当前页数据 */
    readonly items: readonly PixivIllustRow[]
    /** 下一页游标，无更多结果时为 null */
    readonly nextCursor: string | null
}

/** 数据库原始行。 */
interface PixivIllustRecord {
    /** 插画 ID */
    readonly id: string
    /** 标题 */
    readonly title: string
    /** 作者 */
    readonly user_name: string
    /** 页数 */
    readonly page_count: number
    /** 缩略图地址 */
    readonly thumb_url: string | null
    /** 标签 JSON 文本 */
    readonly tags_json: string
    /** 更新时间戳 */
    readonly updated_at: number
}

/**
 * 解析数据库中的标签 JSON，损坏时返回空数组。
 *
 * @param raw 标签 JSON 文本
 * @returns 标签数组
 */
function parseTags(raw: string): string[] {
    try {
        const value: unknown = JSON.parse(raw)
        return Array.isArray(value)
            ? value.filter((tag): tag is string => typeof tag === 'string')
            : []
    } catch {
        return []
    }
}

/** 一次批量查询资料表时最多带的标签数，避免撞上 SQLite 的参数上限。 */
const TAG_PROBE_BATCH_SIZE = 400

/** 把一批作品里的作者与标签强制入库，已存在的封面地址不覆盖。 */
function captureIllustAuthorsAndTags(
    database: AppDatabase,
    illusts: readonly PixivIllustDetail[],
): { authors: number; tags: number } {
    // 同一批里重复的作者与标签只写一次，减少 UPSERT 次数。
    const authors = new Map<string, { userName: string; coverUrl: string | null }>()
    const tags = new Set<string>()
    for (const illust of illusts) {
        if (illust.userId !== null && illust.userId.length > 0 && illust.userName.length > 0) {
            if (!authors.has(illust.userId)) {
                authors.set(illust.userId, {
                    userName: illust.userName,
                    coverUrl:
                        illust.thumbUrl !== null && illust.thumbUrl.length > 0
                            ? illust.thumbUrl
                            : null,
                })
            }
        }
        for (const tag of illust.tags) {
            if (tag.length > 0) {
                tags.add(tag)
            }
        }
    }

    // 收藏列表不带头像：绝不把 avatar_url 写成 NULL，否则会把资料补全/作品同步
    // 已经拿到的头像抹掉。INSERT 不列出该列，冲突时也显式保留旧值。
    const authorStatement = database.prepare(
        `INSERT INTO pixiv_authors (user_id, user_name, fetched_at, cover_url)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(user_id) DO UPDATE SET
            user_name = CASE
                WHEN excluded.user_name <> '' THEN excluded.user_name
                ELSE pixiv_authors.user_name
            END,
            avatar_url = COALESCE(pixiv_authors.avatar_url, excluded.avatar_url),
            cover_url = COALESCE(pixiv_authors.cover_url, excluded.cover_url)`,
    )
    for (const [userId, author] of authors) {
        authorStatement.run(userId, author.userName, author.coverUrl)
    }

    // 只补「还没有资料行」的标签：已有行的译名、推荐图与抓取时间都要保住，
    // 因此先批量探测，再只插入缺失的那些。
    const tagList = [...tags]
    const known = new Set<string>()
    for (let start = 0; start < tagList.length; start += TAG_PROBE_BATCH_SIZE) {
        const batch = tagList.slice(start, start + TAG_PROBE_BATCH_SIZE)
        const placeholders = batch.map(() => '?').join(', ')
        const rows = database
            .prepare(`SELECT tag FROM pixiv_tags WHERE tag IN (${placeholders})`)
            .all(...batch) as unknown as { tag: string }[]
        for (const row of rows) {
            known.add(row.tag)
        }
    }
    const missing = tagList.filter((tag) => !known.has(tag))
    const tagStatement = database.prepare(
        `INSERT INTO pixiv_tags (tag, translated_name, fetched_at)
         VALUES (?, '', 0)
         ON CONFLICT(tag) DO NOTHING`,
    )
    for (const tag of missing) {
        tagStatement.run(tag)
    }
    return { authors: authors.size, tags: tagList.length }
}

/**
 * 读出一批作品里「已完整且新鲜」的 ID。
 *
 * 完整指作者 ID、原文标签、分页原图都不为空；新鲜指 `fetched_at` 在 24 小时内。
 * 命中的作品不必再 UPSERT，翻页时整页命中即可提前收尾，避免为了历史数据烧掉配额。
 *
 * @param database 应用数据库
 * @param illustIds 当页作品 ID
 * @param freshAfter 视为新鲜的时间下界
 * @returns 完整且新鲜的作品 ID 集合
 */
function readFreshIllustIds(
    database: AppDatabase,
    illustIds: readonly string[],
    freshAfter: number,
): Set<string> {
    if (illustIds.length === 0) {
        return new Set()
    }
    const placeholders = illustIds.map(() => '?').join(', ')
    const rows = database
        .prepare(
            `SELECT id FROM pixiv_illusts
             WHERE id IN (${placeholders})
               AND user_id IS NOT NULL AND user_id <> ''
               AND json_valid(tags_json) = 1 AND json_array_length(tags_json) > 0
               AND json_valid(page_urls_json) = 1 AND json_array_length(page_urls_json) > 0
               AND fetched_at >= ?`,
        )
        .all(...illustIds, freshAfter) as unknown as { id: string }[]
    return new Set(rows.map((row) => row.id))
}

/**
 * 同步 Pixiv 公开收藏到本地 `pixiv_illusts`。
 *
 * 凭据缺失或访问令牌过期时先刷新令牌；最多拉取 5 页，每页 30 条。
 * 写入复用 {@link upsertPixivWork}：作品缓存的全部列（作者 ID、译名标签、
 * 分P 原图地址、动图标记、抓取时间与状态）一次写全，不再维护第二条 UPSERT。
 *
 * @param options 同步选项
 * @returns 写入或更新的插画数
 * @throws {AppError} 未登录 Pixiv、令牌刷新失败或数据库写入失败时抛出
 */
export async function syncPixivLibrary(options: PixivLibraryOptions): Promise<PixivLibraryResult> {
    const credentials = await ensurePixivCredentials(options.dataDir)
    if (!credentials.userId) {
        throw new AppError('UNAVAILABLE', '缺少 Pixiv 用户 ID，请重新登录')
    }
    const factory =
        options.clientFactory ??
        ((accessToken: string) => new PixivClient({ accessToken, userId: credentials.userId }))
    const client = factory(credentials.accessToken)

    const updatedAt = Date.now()
    const freshAfter = updatedAt - FRESH_WINDOW_MS
    let offset = 0
    let synced = 0
    let skipped = 0
    let stoppedEarly = false
    let capturedAuthors = 0
    let capturedTags = 0
    for (let page = 0; page < MAX_PAGES; page += 1) {
        await options.waitIfPaused?.()
        if (isAborted(options.signal)) {
            break
        }
        const result = await client.bookmarks(offset, PAGE_SIZE)
        // 整页都是完整且新鲜的缓存：后面的页只会更旧，直接收尾，不再消耗配额。
        const fresh = readFreshIllustIds(
            options.database,
            result.illusts.map((illust) => illust.id),
            freshAfter,
        )
        if (result.illusts.length > 0 && fresh.size === result.illusts.length) {
            skipped += result.illusts.length
            stoppedEarly = true
            break
        }
        // 作者与标签一律入库，与作品是否已经新鲜无关：缓存表可重建，漏写会让侧栏缺项。
        const captured = captureIllustAuthorsAndTags(options.database, result.illusts)
        capturedAuthors += captured.authors
        capturedTags += captured.tags
        for (const illust of result.illusts) {
            await options.waitIfPaused?.()
            if (isAborted(options.signal)) {
                break
            }
            if (fresh.has(illust.id)) {
                skipped += 1
                continue
            }
            upsertPixivWork(options.database, illust, updatedAt)
            synced += 1
        }
        if (result.nextOffset === null) {
            break
        }
        offset = result.nextOffset
    }

    // 作者 ID 自动关联是 best-effort：失败只记日志，不影响已写入的作品。
    let authorsLinked = 0
    try {
        authorsLinked = linkAuthorIds(options.database).linked
    } catch (error) {
        options.logger?.warn('Pixiv 作者 ID 自动关联失败', {
            message: error instanceof Error ? error.message : String(error),
        })
    }

    savePixivCredentials(options.dataDir, { ...credentials, lastSyncAt: Date.now() })
    return {
        synced,
        authorsLinked,
        skipped,
        stoppedEarly,
        authors: capturedAuthors,
        tags: capturedTags,
    }
}

/**
 * 按更新时间倒序分页列出本地收藏资料库。
 *
 * 游标格式为 `${updated_at}:${id}`，与排序键一一对应。
 *
 * @param database 应用数据库
 * @param cursor 上一页末尾游标，首页传 null
 * @param limit 单页数量，默认 60
 * @returns 当前页数据与下一页游标
 * @throws {Error} 数据库查询失败时抛出
 */
export async function listPixivIllusts(
    database: AppDatabase,
    cursor: string | null,
    limit = 60,
): Promise<PixivIllustPage> {
    const columns = 'id, title, user_name, page_count, thumb_url, tags_json, updated_at'
    const pageSize = Math.max(1, Math.trunc(limit))
    let rows: PixivIllustRecord[]
    if (cursor === null) {
        rows = database
            .prepare(
                `SELECT ${columns} FROM pixiv_illusts
                 ORDER BY updated_at DESC, id DESC LIMIT ?`,
            )
            .all(pageSize + 1) as unknown as PixivIllustRecord[]
    } else {
        const separator = cursor.indexOf(':')
        const updatedAt = Number(cursor.slice(0, separator))
        const id = separator >= 0 ? cursor.slice(separator + 1) : ''
        if (separator < 0 || !Number.isFinite(updatedAt) || id.length === 0) {
            throw new AppError('BAD_REQUEST', '收藏资料库游标无效')
        }
        rows = database
            .prepare(
                `SELECT ${columns} FROM pixiv_illusts
                 WHERE updated_at < ? OR (updated_at = ? AND id < ?)
                 ORDER BY updated_at DESC, id DESC LIMIT ?`,
            )
            .all(updatedAt, updatedAt, id, pageSize + 1) as unknown as PixivIllustRecord[]
    }

    const hasMore = rows.length > pageSize
    const visible = hasMore ? rows.slice(0, pageSize) : rows
    const tail = visible[visible.length - 1]
    return {
        items: visible.map((row) => ({
            id: row.id,
            title: row.title,
            userName: row.user_name,
            pageCount: row.page_count,
            thumbUrl: row.thumb_url,
            tags: parseTags(row.tags_json),
        })),
        nextCursor: hasMore && tail ? `${String(tail.updated_at)}:${tail.id}` : null,
    }
}
