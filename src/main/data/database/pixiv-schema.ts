/** Pixiv 资料库结构版本；修改 `pixivDatabaseSchemaSql` 时必须同步递增。 */
export const pixivDatabaseSchemaVersion = 2

/** 0.4.0 全局 Pixiv 资料库结构：只保存跨相册共享的作品、作者、标签资料。 */
export const pixivDatabaseSchemaSql = `
CREATE TABLE IF NOT EXISTS pixiv_illusts (
    illust_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    user_name TEXT NOT NULL DEFAULT '',
    page_count INTEGER NOT NULL DEFAULT 1,
    thumb_url TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0,
    user_id TEXT,
    fetched_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    illust_type TEXT NOT NULL DEFAULT 'illust',
    create_date INTEGER,
    width INTEGER,
    height INTEGER,
    x_restrict INTEGER NOT NULL DEFAULT 0,
    sanity_level INTEGER NOT NULL DEFAULT 1,
    stats_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    series_id TEXT,
    series_title TEXT,
    series_order INTEGER,
    origin TEXT NOT NULL DEFAULT 'local',
    has_local_ever INTEGER NOT NULL DEFAULT 0,
    local_first_seen_at INTEGER,
    local_last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS pixiv_illust_tags (
    illust_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    pixiv_tag_id INTEGER NOT NULL,
    PRIMARY KEY (illust_id, position)
);

CREATE TABLE IF NOT EXISTS pixiv_illust_pages (
    illust_id TEXT NOT NULL,
    page_index INTEGER NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY (illust_id, page_index)
);

CREATE TABLE IF NOT EXISTS pixiv_authors (
    user_id TEXT PRIMARY KEY,
    user_name TEXT NOT NULL DEFAULT '',
    account TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    following INTEGER NOT NULL DEFAULT 0,
    total_works INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT,
    cover_local_key TEXT,
    cover_fetched_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok'
);

CREATE TABLE IF NOT EXISTS pixiv_tags (
    pixiv_tag_id INTEGER PRIMARY KEY AUTOINCREMENT,
    tag TEXT NOT NULL UNIQUE,
    translated_name TEXT NOT NULL DEFAULT '',
    fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT,
    cover_local_key TEXT,
    cover_fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_source TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS pixiv_illusts_fetched_idx ON pixiv_illusts (fetched_at DESC, illust_id DESC);
CREATE INDEX IF NOT EXISTS pixiv_illusts_user_idx ON pixiv_illusts (user_id);
CREATE INDEX IF NOT EXISTS pixiv_illusts_user_name_idx ON pixiv_illusts (user_name);
CREATE INDEX IF NOT EXISTS pixiv_illusts_series_idx ON pixiv_illusts (series_id, series_order);
CREATE INDEX IF NOT EXISTS pixiv_illust_tags_tag_idx ON pixiv_illust_tags (pixiv_tag_id);
CREATE INDEX IF NOT EXISTS pixiv_illust_pages_illust_idx ON pixiv_illust_pages (illust_id);
-- 条件索引化：列表默认筛选 x_restrict = 0 并按抓取时间翻页，走复合索引避免全表+临时排序。
CREATE INDEX IF NOT EXISTS pixiv_illusts_visible_fetched_idx ON pixiv_illusts (x_restrict, fetched_at DESC, illust_id DESC);
-- 作者/系列作品列表：等值过滤后直接按抓取时间有序读取。
CREATE INDEX IF NOT EXISTS pixiv_illusts_user_fetched_idx ON pixiv_illusts (user_id, fetched_at DESC, illust_id DESC);
CREATE INDEX IF NOT EXISTS pixiv_illusts_series_fetched_idx ON pixiv_illusts (series_id, fetched_at DESC, illust_id DESC);
-- 按标题/页数排序：全量索引供允许 R-18 的列表使用，x_restrict = 0 的部分索引供默认列表使用。
CREATE INDEX IF NOT EXISTS pixiv_illusts_title_idx ON pixiv_illusts (title, illust_id);
CREATE INDEX IF NOT EXISTS pixiv_illusts_page_count_idx ON pixiv_illusts (page_count, illust_id);
CREATE INDEX IF NOT EXISTS pixiv_illusts_visible_title_idx ON pixiv_illusts (title, illust_id) WHERE x_restrict = 0;
CREATE INDEX IF NOT EXISTS pixiv_illusts_visible_pages_idx ON pixiv_illusts (page_count, illust_id) WHERE x_restrict = 0;
-- 仅本地列表（has_local_ever = 1）的部分索引，谓词命中时免去过滤与临时排序。
CREATE INDEX IF NOT EXISTS pixiv_illusts_local_fetched_idx ON pixiv_illusts (fetched_at DESC, illust_id DESC) WHERE has_local_ever = 1;
-- 标签 → 作品的覆盖索引：半连接与标签聚合不再回表取 illust_id。
CREATE INDEX IF NOT EXISTS pixiv_illust_tags_lookup_idx ON pixiv_illust_tags (pixiv_tag_id, illust_id);

CREATE TABLE IF NOT EXISTS pixiv_sync_queue (
    illust_id TEXT PRIMARY KEY,
    requested_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS pixiv_sync_queue_retry_idx ON pixiv_sync_queue (next_retry_at, requested_at);
`
