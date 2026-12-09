/**
 * Pixiv 自有表结构。
 *
 * 所有语句都是 `IF NOT EXISTS`，插件每次加载都直接执行；
 * 不检查也不迁移旧结构，结构不符的库由核心层整体重建。
 */
export const pixivSchema = `
CREATE TABLE IF NOT EXISTS pixiv_links (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    illust_id TEXT NOT NULL,
    page_index INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, asset_seq)
);

CREATE TABLE IF NOT EXISTS pixiv_marks (
    album_id TEXT NOT NULL,
    illust_id TEXT NOT NULL,
    status TEXT NOT NULL,
    checked_at INTEGER,
    PRIMARY KEY (album_id, illust_id)
);

CREATE TABLE IF NOT EXISTS pixiv_illusts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    page_count INTEGER NOT NULL DEFAULT 1,
    thumb_url TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    user_id TEXT,
    page_urls_json TEXT,
    translated_tags_json TEXT NOT NULL DEFAULT '[]',
    is_ugoira INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    illust_type TEXT NOT NULL DEFAULT 'illust',
    create_date TEXT,
    width INTEGER,
    height INTEGER,
    x_restrict INTEGER NOT NULL DEFAULT 0,
    sanity_level INTEGER NOT NULL DEFAULT 1,
    stats_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    series_id TEXT,
    series_title TEXT,
    series_order INTEGER
);

CREATE INDEX IF NOT EXISTS pixiv_links_illust_page_idx ON pixiv_links (illust_id, page_index);
CREATE INDEX IF NOT EXISTS pixiv_links_illust_idx ON pixiv_links (illust_id);

/*
 * assets 表由核心创建；这里只补一个覆盖同步队列排序与文件名过滤的索引。
 * 同步游标按 (added_at DESC, seq DESC) 单向下行，把 filename 一并放进索引后，
 * 判断「像不像 Pixiv 文件名」不再需要回表。
 */
CREATE INDEX IF NOT EXISTS pixiv_assets_sync_idx
    ON assets (album_id, deleted_at, added_at DESC, seq DESC, filename);
CREATE INDEX IF NOT EXISTS pixiv_illusts_fetched_idx ON pixiv_illusts (fetched_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pixiv_illusts_user_present_idx
    ON pixiv_illusts (user_id)
    WHERE user_id IS NOT NULL AND user_id <> '';
CREATE INDEX IF NOT EXISTS pixiv_illusts_series_idx ON pixiv_illusts (series_id, series_order);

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
    cover_fetched_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pixiv_tags (
    tag TEXT PRIMARY KEY,
    translated_name TEXT NOT NULL DEFAULT '',
    fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT,
    cover_local_key TEXT,
    cover_fetched_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pixiv_image_cache (
    cache_key  TEXT PRIMARY KEY,
    url        TEXT NOT NULL,
    partition  TEXT NOT NULL,
    ext        TEXT NOT NULL,
    bytes      INTEGER NOT NULL DEFAULT 0,
    width      INTEGER,
    height     INTEGER,
    fetched_at INTEGER NOT NULL,
    last_access INTEGER NOT NULL DEFAULT 0,
    source     TEXT NOT NULL DEFAULT 'proxy'
);

CREATE INDEX IF NOT EXISTS pixiv_image_cache_partition_idx
    ON pixiv_image_cache (partition, last_access DESC);

CREATE TABLE IF NOT EXISTS pixiv_custom_tags (
    illust_id TEXT NOT NULL,
    tag_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (illust_id, tag_key)
);

CREATE INDEX IF NOT EXISTS pixiv_custom_tags_illust_idx ON pixiv_custom_tags (illust_id);

CREATE TABLE IF NOT EXISTS pixiv_sync_checkpoints (
    album_id TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pixiv_download_pages (
    illust_id TEXT NOT NULL,
    page_index INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'failed',
    bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (illust_id, page_index)
);

CREATE INDEX IF NOT EXISTS pixiv_download_pages_status_idx
    ON pixiv_download_pages (illust_id, status);
`
