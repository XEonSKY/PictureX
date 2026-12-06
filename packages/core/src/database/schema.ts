import { createHash } from 'node:crypto'

/**
 * 数据库结构基线版本。
 *
 * 不提供任何旧库迁移：打开时结构指纹不一致就把旧库整体备份并重建。
 * 后续每次破坏性改动只需修改 `baselineSql`，指纹会自动变化。
 */
export const baselineVersion = 0

/**
 * 当前数据库完整结构。
 *
 * 全部语句都是幂等的（`CREATE ... IF NOT EXISTS`），每次打开都会执行，
 * 保证新库与结构漂移的空库都能直接可用。
 */
export const baselineSql = `
CREATE TABLE IF NOT EXISTS album_locks (
    album_id TEXT PRIMARY KEY,
    task_id TEXT,
    kind TEXT NOT NULL,
    pid INTEGER,
    acquired_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS albums (
    id TEXT PRIMARY KEY,
    root_path TEXT NOT NULL,
    name TEXT NOT NULL,
    format_version INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'online',
    last_opened_at INTEGER,
    last_synced_at INTEGER,
    cover_seq INTEGER,
    pixiv_mode INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'owned',
    data_dir TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS asset_lqip (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    hash TEXT NOT NULL,
    color TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (album_id, asset_seq)
);

CREATE TABLE IF NOT EXISTS asset_tags (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    tag_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (album_id, asset_seq, tag_id)
);

CREATE TABLE IF NOT EXISTS asset_vectors (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    dim INTEGER NOT NULL,
    quant TEXT NOT NULL,
    vec BLOB NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (album_id, asset_seq)
);

CREATE TABLE IF NOT EXISTS assets (
    album_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    seq_hex TEXT NOT NULL,
    origin_device TEXT NOT NULL,
    global_id TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    ext TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    sha256 TEXT,
    phash TEXT,
    taken_at INTEGER,
    added_at INTEGER NOT NULL,
    deleted_at INTEGER,
    favorite INTEGER NOT NULL DEFAULT 0,
    meta_json TEXT NOT NULL DEFAULT '{}',
    legacy_id TEXT,
    PRIMARY KEY (album_id, seq)
);

CREATE TABLE IF NOT EXISTS conflicts (
    id TEXT PRIMARY KEY,
    album_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    key TEXT NOT NULL,
    local_json TEXT,
    remote_json TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    fingerprint TEXT,
    name TEXT,
    last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS field_clocks (
    album_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    field TEXT NOT NULL,
    wall INTEGER NOT NULL,
    counter INTEGER NOT NULL,
    device TEXT NOT NULL,
    PRIMARY KEY (album_id, entity, entity_key, field)
);

CREATE TABLE IF NOT EXISTS global_tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    display_names TEXT NOT NULL DEFAULT '{}',
    origin TEXT NOT NULL DEFAULT 'local',
    color TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS import_items (
    task_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    status TEXT NOT NULL,
    asset_seq INTEGER,
    error TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, source_path)
);

CREATE TABLE IF NOT EXISTS import_tasks (
    id TEXT PRIMARY KEY,
    album_id TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_root TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    total INTEGER NOT NULL DEFAULT 0,
    processed INTEGER NOT NULL DEFAULT 0,
    imported INTEGER NOT NULL DEFAULT 0,
    duplicated INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    error TEXT
);

CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS sync_outbox (
    id TEXT PRIMARY KEY,
    album_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    record_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
);

CREATE TABLE IF NOT EXISTS system_messages (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'system',
    level TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link TEXT,
    read_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tag_album_counts (
    tag_id TEXT NOT NULL,
    album_id TEXT NOT NULL,
    assets INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tag_id, album_id)
);

CREATE TABLE IF NOT EXISTS tag_counts (
    tag_id TEXT PRIMARY KEY,
    assets INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tags (
    album_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    display_names TEXT NOT NULL DEFAULT '{}',
    origin TEXT NOT NULL,
    color TEXT,
    asset_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (album_id, id),
    UNIQUE (album_id, name_key)
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    album_id TEXT,
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    current TEXT
);

CREATE TABLE IF NOT EXISTS thumb_cache (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    size INTEGER NOT NULL,
    pack_id TEXT,
    offset INTEGER,
    length INTEGER,
    crc32 INTEGER,
    fingerprint TEXT,
    state TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    last_access INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    error TEXT,
    PRIMARY KEY (album_id, asset_seq, size)
);

CREATE TABLE IF NOT EXISTS tombstones (
    album_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    wall INTEGER NOT NULL,
    counter INTEGER NOT NULL,
    device TEXT NOT NULL,
    PRIMARY KEY (album_id, entity, entity_key)
);

CREATE INDEX IF NOT EXISTS asset_tags_global_tag_idx ON asset_tags (tag_id);

CREATE INDEX IF NOT EXISTS asset_tags_tag_idx ON asset_tags (album_id, tag_id, asset_seq);

CREATE INDEX IF NOT EXISTS asset_vectors_model_idx ON asset_vectors (album_id, model_id);

CREATE INDEX IF NOT EXISTS assets_filename_idx ON assets (album_id, filename);

CREATE UNIQUE INDEX IF NOT EXISTS assets_global_id_idx ON assets (global_id);

CREATE INDEX IF NOT EXISTS assets_library_cursor_idx
    ON assets (deleted_at, COALESCE(taken_at, added_at) DESC, album_id DESC, seq DESC);

CREATE INDEX IF NOT EXISTS assets_library_sort_idx
    ON assets (album_id, deleted_at, COALESCE(taken_at, added_at) DESC, seq DESC);

CREATE INDEX IF NOT EXISTS assets_sha_idx ON assets (album_id, sha256);

CREATE INDEX IF NOT EXISTS assets_sort_added_idx ON assets (album_id, deleted_at, added_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS assets_sort_taken_idx ON assets (album_id, deleted_at, taken_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS field_clocks_entity_idx ON field_clocks (album_id, entity);

CREATE INDEX IF NOT EXISTS system_messages_created_idx
    ON system_messages (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS system_messages_unread_idx
    ON system_messages (read_at, created_at DESC);

CREATE INDEX IF NOT EXISTS tag_album_counts_album_idx ON tag_album_counts (album_id, assets DESC);

CREATE INDEX IF NOT EXISTS tag_counts_assets_idx ON tag_counts (assets DESC);

CREATE INDEX IF NOT EXISTS tasks_album_idx ON tasks (album_id, created_at);

CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks (status, created_at);

CREATE INDEX IF NOT EXISTS thumb_album_state_idx ON thumb_cache (album_id, state);

CREATE INDEX IF NOT EXISTS thumb_lru_idx ON thumb_cache (last_access);

CREATE INDEX IF NOT EXISTS tombstones_entity_idx ON tombstones (album_id, entity);

CREATE TRIGGER IF NOT EXISTS asset_tags_count_delete AFTER DELETE ON asset_tags
WHEN EXISTS (
    SELECT 1 FROM assets
    WHERE album_id = OLD.album_id AND seq = OLD.asset_seq AND deleted_at IS NULL
)
BEGIN
    UPDATE tag_counts SET assets = MAX(0, assets - 1) WHERE tag_id = OLD.tag_id;
    UPDATE tag_album_counts SET assets = MAX(0, assets - 1)
    WHERE tag_id = OLD.tag_id AND album_id = OLD.album_id;
END;

CREATE TRIGGER IF NOT EXISTS asset_tags_count_insert AFTER INSERT ON asset_tags
BEGIN
    INSERT INTO tag_counts (tag_id, assets, updated_at) VALUES (NEW.tag_id, 1, 0)
    ON CONFLICT(tag_id) DO UPDATE SET assets = assets + 1;
    INSERT INTO tag_album_counts (tag_id, album_id, assets) VALUES (NEW.tag_id, NEW.album_id, 1)
    ON CONFLICT(tag_id, album_id) DO UPDATE SET assets = assets + 1;
END;

CREATE TRIGGER IF NOT EXISTS asset_tags_count_update AFTER UPDATE OF tag_id ON asset_tags
BEGIN
    UPDATE tag_counts SET assets = MAX(0, assets - 1) WHERE tag_id = OLD.tag_id;
    INSERT INTO tag_counts (tag_id, assets, updated_at) VALUES (NEW.tag_id, 1, 0)
    ON CONFLICT(tag_id) DO UPDATE SET assets = assets + 1;
    UPDATE tag_album_counts SET assets = MAX(0, assets - 1)
    WHERE tag_id = OLD.tag_id AND album_id = OLD.album_id;
    INSERT INTO tag_album_counts (tag_id, album_id, assets) VALUES (NEW.tag_id, NEW.album_id, 1)
    ON CONFLICT(tag_id, album_id) DO UPDATE SET assets = assets + 1;
END;

CREATE TRIGGER IF NOT EXISTS assets_tag_count_restore AFTER UPDATE OF deleted_at ON assets
WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL
BEGIN
    UPDATE tag_counts SET assets = assets + 1
    WHERE tag_id IN (SELECT tag_id FROM asset_tags WHERE album_id = NEW.album_id AND asset_seq = NEW.seq);
    UPDATE tag_album_counts SET assets = assets + 1
    WHERE album_id = NEW.album_id
      AND tag_id IN (SELECT tag_id FROM asset_tags WHERE album_id = NEW.album_id AND asset_seq = NEW.seq);
END;

CREATE TRIGGER IF NOT EXISTS assets_tag_count_trash AFTER UPDATE OF deleted_at ON assets
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
    UPDATE tag_counts SET assets = MAX(0, assets - 1)
    WHERE tag_id IN (SELECT tag_id FROM asset_tags WHERE album_id = NEW.album_id AND asset_seq = NEW.seq);
    UPDATE tag_album_counts SET assets = MAX(0, assets - 1)
    WHERE album_id = NEW.album_id
      AND tag_id IN (SELECT tag_id FROM asset_tags WHERE album_id = NEW.album_id AND asset_seq = NEW.seq);
END;
`

/** 结构指纹：记录在 `kv` 表，用于识别旧结构并触发重建。 */
export const baselineFingerprint = createHash('sha256')
    .update(baselineSql)
    .digest('hex')
    .slice(0, 16)
