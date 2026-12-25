import type { AppDatabase } from '../../data/database'
import type { PixivIllustDetail } from './client'
import { toUnixSeconds } from '../../data/util/time'

/**
 * 把作品详情里的作者资料（昵称、头像）写入资料缓存。
 *
 * 作品同步只补昵称与头像，**不写** `fetched_at`：该列表示「资料是否已完整补全过」，
 * 若被作品同步写成非 0，在线 tab 会误判作者资料已补齐而不再请求 `/v1/user/detail`。
 * 头像为空时不覆盖已有值，避免列表响应缺少头像把补全过的头像抹掉。
 *
 * @param database 应用数据库
 * @param detail 插画详情
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
export function touchAuthorFromIllust(database: AppDatabase, detail: PixivIllustDetail): void {
    const userId = detail.userId
    if (userId === null || userId.length === 0) {
        // 没有上游作者 ID 时无法在资料表里定位（历史数据只有昵称），交给作者列表的本地键聚合。
        return
    }
    database
        .prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, fetched_at)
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
 * 把插画详情写入本地作品缓存。
 *
 * 批量下载与相册同步共用同一份 UPSERT，避免两处字段口径漂移。
 * `origin` 区分最近一次写入来源：在线浏览类抓取传 `online`，同步、下载与导入保持
 * 默认 `local`；只有 `local` 写入才更新本地首次/最近出现时间。
 * 写入后顺带刷新作者昵称与头像（见 {@link touchAuthorFromIllust}）。
 *
 * @param database 应用数据库
 * @param detail 插画详情
 * @param fetchedAt 抓取时间戳（毫秒）
 * @param origin 数据来源；默认 `local`
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
export function upsertPixivWork(
    database: AppDatabase,
    detail: PixivIllustDetail,
    fetchedAt: number,
    origin: 'local' | 'online' = 'local',
): void {
    const storedAt = toUnixSeconds(fetchedAt)
    const localSeenAt = origin === 'local' ? storedAt : null
    database
        .prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at,
                illust_type, create_date, width, height, x_restrict, sanity_level,
                stats_json, description, series_id, series_title, series_order,
                origin, local_first_seen_at, local_last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                user_name = excluded.user_name,
                user_id = excluded.user_id,
                page_count = excluded.page_count,
                thumb_url = excluded.thumb_url,
                tags_json = excluded.tags_json,
                translated_tags_json = excluded.translated_tags_json,
                page_urls_json = excluded.page_urls_json,
                is_ugoira = excluded.is_ugoira,
                fetched_at = excluded.fetched_at,
                status = 'ok',
                updated_at = excluded.updated_at,
                illust_type = excluded.illust_type,
                create_date = excluded.create_date,
                width = excluded.width,
                height = excluded.height,
                x_restrict = excluded.x_restrict,
                sanity_level = excluded.sanity_level,
                stats_json = excluded.stats_json,
                description = excluded.description,
                series_id = excluded.series_id,
                series_title = excluded.series_title,
                series_order = excluded.series_order,
                origin = excluded.origin,
                local_first_seen_at = COALESCE(
                    pixiv_illusts.local_first_seen_at, excluded.local_first_seen_at
                ),
                local_last_seen_at = COALESCE(
                    excluded.local_last_seen_at, pixiv_illusts.local_last_seen_at
                )`,
        )
        .run(
            detail.id,
            detail.title,
            detail.userName,
            detail.userId,
            detail.pageCount,
            detail.thumbUrl,
            JSON.stringify([...detail.tags]),
            JSON.stringify([...detail.translatedTags]),
            JSON.stringify([...detail.urls]),
            detail.isUgoira ? 1 : 0,
            storedAt,
            storedAt,
            detail.illustType ?? 'illust',
            detail.createDate ?? null,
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
    touchAuthorFromIllust(database, detail)
}

/**
 * 标记作品在上游已删除或不可见（404 / 无权限访问）。
 *
 * 行不存在时先插入占位行再更新状态，保证本地库也能识别这个作品已经不可用；
 * `status = 'missing'` 会让待同步筛选、资料库补齐与详情读取都直接跳过它，
 * 避免每轮同步都对同一个已删除或被隐藏的作品反复请求上游。
 * 已有行的标题、作者与标签等元数据保持不变，只更新时间与状态。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @param nowMs 标记时间戳（毫秒）
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
export function markPixivWorkMissing(
    database: AppDatabase,
    illustId: string,
    nowMs: number = Date.now(),
): void {
    const storedAt = toUnixSeconds(nowMs)
    database
        .prepare(
            `INSERT OR IGNORE INTO pixiv_illusts (id, title, user_name, page_count, updated_at)
             VALUES (?, '', '', 0, ?)`,
        )
        .run(illustId, storedAt)
    database
        .prepare(
            `UPDATE pixiv_illusts
             SET status = 'missing', fetched_at = ?, updated_at = ?
             WHERE id = ?`,
        )
        .run(storedAt, storedAt, illustId)
}

/** 单条 UPDATE 最多带的作品数，避免撞上 SQLite 的绑定变量上限。 */
const LOCAL_MARK_CHUNK = 500

/**
 * 标记作品曾经在本地存在。
 *
 * 只在作品真正落成本地资产时调用；删除本地链接不回退该标记，因此“本地存在过”
 * 能在资产被删除后继续保留。首次出现时间只写一次，最近出现时间每次刷新。
 *
 * @param database 应用数据库
 * @param illustIds 作品 ID 列表
 * @param now 当前时间戳（毫秒）
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
export function markPixivWorksLocal(
    database: AppDatabase,
    illustIds: readonly string[],
    now: number,
): void {
    const storedNow = toUnixSeconds(now)
    for (let start = 0; start < illustIds.length; start += LOCAL_MARK_CHUNK) {
        const chunk = illustIds.slice(start, start + LOCAL_MARK_CHUNK)
        if (chunk.length === 0) {
            continue
        }
        const placeholders = chunk.map(() => '?').join(', ')
        database
            .prepare(
                `UPDATE pixiv_illusts
                 SET has_local_ever = 1,
                     local_first_seen_at = COALESCE(local_first_seen_at, ?),
                     local_last_seen_at = ?
                 WHERE id IN (${placeholders})`,
            )
            .run(storedNow, storedNow, ...chunk)
    }
}

/**
 * 解析给新下载分P 使用的本机设备 ID。
 *
 * 引擎在任务入口已注入设备 ID；单元测试或直接调用时退回相册内已有资产的来源设备，
 * 保证新资产仍能生成稳定的全局 ID。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param explicit 调用方显式传入的设备 ID
 * @returns 8 位设备 ID
 */
export function resolveDeviceId(
    database: AppDatabase,
    albumId: string,
    explicit: string | undefined,
): string {
    if (explicit !== undefined && explicit.length > 0) {
        return explicit
    }
    const row = database
        .prepare('SELECT origin_device FROM assets WHERE album_id = ? ORDER BY seq ASC LIMIT 1')
        .get(albumId) as { origin_device: string } | undefined
    return row?.origin_device ?? '00000000'
}
