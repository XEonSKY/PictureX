import type { DatabaseSync } from 'node:sqlite'

/**
 * 把核心 `app.db` 挂到 Pixiv 资料库连接，并创建只读查询依赖的临时视图。
 *
 * 主线程模块连接与查询 worker 的只读连接共用这份语句，避免两处视图漂移
 * 导致 `pixiv_tags` / `pixiv_authors` 的字段口径不一致。
 *
 * @param handle Pixiv 资料库底层连接
 * @param appDatabasePath 核心 `app.db` 路径
 * @returns 无
 */
export function attachPixivAppViews(handle: DatabaseSync, appDatabasePath: string): void {
    handle.exec(`ATTACH DATABASE '${appDatabasePath.replaceAll("'", "''")}' AS app`)
    handle.exec(
        `CREATE TEMP VIEW albums AS
         SELECT album_id, path, type, name, created_at, updated_at,
                album_id AS id, path AS root_path, type AS kind
         FROM app.albums`,
    )
    handle.exec(`
        CREATE TEMP VIEW pixiv_illusts AS
        SELECT i.illust_id AS id, i.title, i.user_name, i.page_count, i.thumb_url,
            i.updated_at, i.user_id,
            CASE WHEN i.illust_type = 'ugoira' THEN 1 ELSE 0 END AS is_ugoira,
            i.fetched_at, i.status, i.illust_type,
            CASE WHEN i.create_date IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%SZ', i.create_date, 'unixepoch') END AS create_date,
            i.width, i.height, i.x_restrict, i.sanity_level, i.stats_json, i.description,
            i.series_id, i.series_title, i.series_order, i.origin, i.has_local_ever,
            i.local_first_seen_at, i.local_last_seen_at
        FROM main.pixiv_illusts i;
        CREATE TEMP VIEW pixiv_tags AS
        SELECT tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source
        FROM main.pixiv_tags;
        CREATE TEMP VIEW pixiv_authors AS
        SELECT user_id, user_name, account, comment, avatar_url, following, total_works, fetched_at,
               cover_url, cover_local_key, cover_fetched_at, status
        FROM main.pixiv_authors;
    `)
}
