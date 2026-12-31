/**
 * 相册库结构（0.4.0）。
 *
 * - 普通相册：`<相册根>/.px/index.db`，资产与标签不带 `album_id`，主键为 `file_id`/`tag_id`；
 * - 关联/逻辑相册：数据根 `link.db`，所有表带 `album_id` 组成复合主键。
 *
 * 两套库的相册级 Pixiv 表列不同：普通相册省略 `album_id`，link 版本带 `album_id`。
 */

/** 普通相册 `.px/index.db` 的完整结构。 */
export const normalAlbumSchemaSql = `
CREATE TABLE IF NOT EXISTS files (
    file_id INTEGER PRIMARY KEY,
    storage_key TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    sort_at INTEGER NOT NULL DEFAULT 0,
    favorite INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS file_exts (
    file_id INTEGER PRIMARY KEY,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    sha256 TEXT,
    phash TEXT,
    taken_at INTEGER,
    meta_json TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY (file_id) REFERENCES files(file_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tags (
    tag_id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    display_names TEXT NOT NULL DEFAULT '{}',
    color TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_tags (
    file_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (file_id, tag_id),
    FOREIGN KEY (file_id) REFERENCES files(file_id) ON DELETE CASCADE,
    FOREIGN KEY (tag_id) REFERENCES tags(tag_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS files_added_idx ON files (added_at DESC, file_id DESC);
CREATE INDEX IF NOT EXISTS files_deleted_idx ON files (deleted_at, file_id);
CREATE INDEX IF NOT EXISTS files_sort_idx ON files (deleted_at, sort_at DESC, file_id DESC);
CREATE INDEX IF NOT EXISTS files_fav_sort_idx ON files (deleted_at, favorite, sort_at DESC, file_id DESC);
CREATE INDEX IF NOT EXISTS file_exts_sha256_idx ON file_exts (sha256);
CREATE INDEX IF NOT EXISTS file_tags_tag_idx ON file_tags (tag_id, file_id);

-- 关键词搜索：trigram 支持 ≥3 字符的子串索引；contentless 外部内容由触发器同步。
CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
    storage_key,
    content='files',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 0'
);
CREATE TRIGGER IF NOT EXISTS files_fts_ai AFTER INSERT ON files BEGIN
    INSERT INTO files_fts(rowid, storage_key) VALUES (new.rowid, new.storage_key);
END;
CREATE TRIGGER IF NOT EXISTS files_fts_ad AFTER DELETE ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, storage_key) VALUES ('delete', old.rowid, old.storage_key);
END;
CREATE TRIGGER IF NOT EXISTS files_fts_au AFTER UPDATE OF storage_key ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, storage_key) VALUES ('delete', old.rowid, old.storage_key);
    INSERT INTO files_fts(rowid, storage_key) VALUES (new.rowid, new.storage_key);
END;
`

/** 数据根 `link.db` 的完整结构（所有相册级表带 `album_id`）。 */
export const linkAlbumSchemaSql = `
CREATE TABLE IF NOT EXISTS album_meta (
    album_id INTEGER PRIMARY KEY,
    format_version INTEGER NOT NULL DEFAULT 1,
    pixiv_mode INTEGER NOT NULL DEFAULT 0,
    cover_file_id INTEGER,
    revision INTEGER NOT NULL DEFAULT 0,
    max_file_id INTEGER NOT NULL DEFAULT 0,
    counts_json TEXT NOT NULL DEFAULT '{"files":0,"tags":0}',
    sequence_json TEXT NOT NULL DEFAULT '{}',
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    included_segments_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS files (
    album_id INTEGER NOT NULL,
    file_id INTEGER NOT NULL,
    storage_key TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    sort_at INTEGER NOT NULL DEFAULT 0,
    favorite INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, file_id)
);

CREATE TABLE IF NOT EXISTS file_exts (
    album_id INTEGER NOT NULL,
    file_id INTEGER NOT NULL,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    sha256 TEXT,
    phash TEXT,
    taken_at INTEGER,
    meta_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (album_id, file_id)
);

CREATE TABLE IF NOT EXISTS tags (
    album_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    display_names TEXT NOT NULL DEFAULT '{}',
    color TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (album_id, tag_id),
    UNIQUE (album_id, name_key)
);

CREATE TABLE IF NOT EXISTS file_tags (
    album_id INTEGER NOT NULL,
    file_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (album_id, file_id, tag_id)
);

CREATE INDEX IF NOT EXISTS link_files_added_idx ON files (album_id, added_at DESC, file_id DESC);
CREATE INDEX IF NOT EXISTS link_files_sort_idx ON files (album_id, sort_at DESC, file_id DESC);
CREATE INDEX IF NOT EXISTS link_files_fav_sort_idx ON files (album_id, favorite, sort_at DESC, file_id DESC);
CREATE INDEX IF NOT EXISTS link_file_exts_sha256_idx ON file_exts (album_id, sha256);
CREATE INDEX IF NOT EXISTS link_file_tags_tag_idx ON file_tags (album_id, tag_id, file_id);

CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
    storage_key,
    content='files',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 0'
);
CREATE TRIGGER IF NOT EXISTS files_fts_ai AFTER INSERT ON files BEGIN
    INSERT INTO files_fts(rowid, storage_key) VALUES (new.rowid, new.storage_key);
END;
CREATE TRIGGER IF NOT EXISTS files_fts_ad AFTER DELETE ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, storage_key) VALUES ('delete', old.rowid, old.storage_key);
END;
CREATE TRIGGER IF NOT EXISTS files_fts_au AFTER UPDATE OF storage_key ON files BEGIN
    INSERT INTO files_fts(files_fts, rowid, storage_key) VALUES ('delete', old.rowid, old.storage_key);
    INSERT INTO files_fts(rowid, storage_key) VALUES (new.rowid, new.storage_key);
END;
`

/** 相册库结构版本（写入 `index.json.formatVersion` 与 `album_meta.format_version`）。 */
/**
 * 公开接口。
 * @public
 */
export const albumSchemaVersion = 4
