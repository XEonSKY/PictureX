import type { AppDatabase } from '../../data/database'
import type { PixivIllustDetail } from './client'
import { toUnixSeconds } from '../../data/util/time'

/**
 * 写入或更新一个 Pixiv 标签字典行，已有译名不被空值覆盖。
 *
 * @param database 应用数据库
 * @param tag 标签原文
 * @param translatedName 标签译名，可为空
 * @returns 标签自增主键
 */
function upsertPixivTag(database: AppDatabase, tag: string, translatedName = ''): number {
    const row = database
        .prepare(
            `INSERT INTO main.pixiv_tags (tag, translated_name) VALUES (?, ?)
             ON CONFLICT(tag) DO UPDATE SET translated_name =
                CASE WHEN excluded.translated_name <> '' THEN excluded.translated_name
                     ELSE pixiv_tags.translated_name END
             RETURNING pixiv_tag_id`,
        )
        .get(tag, translatedName) as { pixiv_tag_id: number }
    return row.pixiv_tag_id
}

/**
 * 把作品详情里的作者资料（昵称、头像）写入资料缓存。
 *
 * @param database 应用数据库
 * @param detail 插画详情
 * @returns 无
 */
export function touchAuthorFromIllust(database: AppDatabase, detail: PixivIllustDetail): void {
    const userId = detail.userId
    if (userId === null || userId.length === 0) {
        return
    }
    database
        .prepare(
            `INSERT INTO main.pixiv_authors (user_id, user_name, avatar_url, fetched_at)
             VALUES (?, ?, ?, 0)
             ON CONFLICT(user_id) DO UPDATE SET
                user_name = CASE
                    WHEN excluded.user_name <> '' THEN excluded.user_name
                    ELSE pixiv_authors.user_name
                END,
                avatar_url = CASE
                    WHEN excluded.avatar_url IS NOT NULL AND excluded.avatar_url <> ''
                        THEN excluded.avatar_url
                    ELSE pixiv_authors.avatar_url
                END`,
        )
        .run(userId, detail.userName, detail.authorAvatarUrl ?? null)
}

/**
 * 把插画详情写入本地作品资料库，并同步规范化标签与分页关系。
 *
 * @param database 应用数据库
 * @param detail 插画详情
 * @param fetchedAt 抓取时间戳（毫秒）
 * @param origin 数据来源；默认 local
 * @returns 无
 */
export function upsertPixivWork(
    database: AppDatabase,
    detail: PixivIllustDetail,
    fetchedAt: number,
    origin: 'local' | 'online' = 'local',
): void {
    const storedAt = toUnixSeconds(fetchedAt)
    const localSeenAt = origin === 'local' ? storedAt : null
    const createDate =
        detail.createDate == null || detail.createDate.length === 0
            ? null
            : Math.floor(Date.parse(detail.createDate) / 1000) || null
    // 一件作品的插画行、标签关联、分页与作者合并成一次提交：
    // 逐条自动提交在 DELETE 日志模式下每次都要落盘同步，整页同步会被放大成数百次提交。
    database.transaction(() => {
        database
            .prepare(
                `INSERT INTO main.pixiv_illusts (
                illust_id, title, user_name, user_id, page_count, thumb_url, fetched_at, status,
                updated_at, illust_type, create_date, width, height, x_restrict, sanity_level,
                stats_json, description, series_id, series_title, series_order, origin,
                local_first_seen_at, local_last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(illust_id) DO UPDATE SET
                title = excluded.title, user_name = excluded.user_name, user_id = excluded.user_id,
                page_count = excluded.page_count, thumb_url = excluded.thumb_url,
                fetched_at = excluded.fetched_at, status = 'ok', updated_at = excluded.updated_at,
                illust_type = excluded.illust_type, create_date = excluded.create_date,
                width = excluded.width, height = excluded.height, x_restrict = excluded.x_restrict,
                sanity_level = excluded.sanity_level, stats_json = excluded.stats_json,
                description = excluded.description, series_id = excluded.series_id,
                series_title = excluded.series_title, series_order = excluded.series_order,
                origin = CASE
                    WHEN pixiv_illusts.origin = 'local' THEN 'local'
                    ELSE excluded.origin
                END,
                local_first_seen_at = COALESCE(pixiv_illusts.local_first_seen_at, excluded.local_first_seen_at),
                local_last_seen_at = COALESCE(excluded.local_last_seen_at, pixiv_illusts.local_last_seen_at)`,
            )
            .run(
                detail.id,
                detail.title,
                detail.userName,
                detail.userId,
                detail.pageCount,
                detail.thumbUrl,
                storedAt,
                storedAt,
                detail.illustType ?? 'illust',
                createDate,
                detail.width ?? null,
                detail.height ?? null,
                detail.xRestrict ?? 0,
                detail.sanityLevel ?? 1,
                JSON.stringify(detail.stats ?? { views: 0, bookmarks: 0, comments: 0 }),
                detail.description ?? '',
                detail.series?.id ?? null,
                detail.series?.title ?? null,
                detail.series?.order ?? null,
                origin,
                localSeenAt,
                localSeenAt,
            )
        database.prepare('DELETE FROM main.pixiv_illust_tags WHERE illust_id = ?').run(detail.id)
        const insertTag = database.prepare(
            'INSERT INTO main.pixiv_illust_tags (illust_id, position, pixiv_tag_id) VALUES (?, ?, ?)',
        )
        detail.tags.forEach((raw, position) => {
            const name = raw.trim()
            if (name.length === 0) {
                return
            }
            insertTag.run(
                detail.id,
                position,
                upsertPixivTag(database, name, detail.translatedTags[position] ?? ''),
            )
        })
        database.prepare('DELETE FROM main.pixiv_illust_pages WHERE illust_id = ?').run(detail.id)
        const insertPage = database.prepare(
            'INSERT INTO main.pixiv_illust_pages (illust_id, page_index, url) VALUES (?, ?, ?)',
        )
        detail.urls.forEach((url, pageIndex) => {
            insertPage.run(detail.id, pageIndex, url)
        })
        touchAuthorFromIllust(database, detail)
    })
}

/**
 * 把浏览过的在线作品资料写入本地 Pixiv 资料库。
 *
 * 在线浏览只缓存图片字节，这里把打开作品时拿到的标题、作者、标签与分P一并入库，
 * 让本地作品库、作者与标签统计能随浏览积累；已标记为本地来源的作品不会被降级为在线。
 *
 * @param database 应用数据库
 * @param detail 插画详情
 * @param fetchedAt 抓取时间戳（毫秒）
 * @param origin 数据来源：相册里已有该作品文件时为 local，否则为 online
 * @returns 此前资料库中不存在该作品（本次为首次入库）时返回 true
 */
export function recordVisitedPixivWork(
    database: AppDatabase,
    detail: PixivIllustDetail,
    fetchedAt: number,
    origin: 'local' | 'online' = 'online',
): boolean {
    const existed =
        database
            .prepare('SELECT 1 AS found FROM main.pixiv_illusts WHERE illust_id = ?')
            .get(detail.id) !== undefined
    upsertPixivWork(database, detail, fetchedAt, origin)
    return !existed
}
