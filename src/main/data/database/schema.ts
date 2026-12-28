import { createHash } from 'node:crypto'

/**
 * `app.db` 结构基线版本。
 *
 * 0.4.0 起 `app.db` 只保留全局机器数据：相册登记、任务中心、系统消息、相册锁、迁移指纹。
 * 资产、标签与 Pixiv 数据都在相册库或独立模块库中，不在此库建表。
 */
export const baselineVersion = 4

/**
 * 当前 `app.db` 完整结构。
 *
 * 全部语句幂等（`CREATE ... IF NOT EXISTS`），仅在首次建库时执行；版本与结构指纹
 * 匹配时走零 DDL 快路径，不匹配时由打开入口备份旧库并重建。
 */
export const baselineSql = `
CREATE TABLE IF NOT EXISTS albums (
    album_id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS album_locks (
    album_id INTEGER PRIMARY KEY,
    task_id TEXT,
    kind TEXT NOT NULL,
    pid INTEGER,
    acquired_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS system_messages (
    message_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'system',
    level TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    link TEXT,
    read_at INTEGER,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    album_id INTEGER,
    status TEXT NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL DEFAULT '{}',
    result_json TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    current TEXT
);

CREATE TABLE IF NOT EXISTS import_tasks (
    task_id TEXT PRIMARY KEY,
    album_id INTEGER NOT NULL,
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

CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE INDEX IF NOT EXISTS system_messages_created_idx ON system_messages (created_at DESC, message_id DESC);
CREATE INDEX IF NOT EXISTS system_messages_unread_idx ON system_messages (read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS tasks_album_idx ON tasks (album_id, created_at);
CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks (status, created_at);
CREATE INDEX IF NOT EXISTS import_tasks_album_idx ON import_tasks (album_id, created_at);
`

/** 结构指纹：记录在 `kv` 表，用于识别不兼容结构并触发备份重建。 */
export const baselineFingerprint = createHash('sha256')
    .update(baselineSql)
    .digest('hex')
    .slice(0, 16)
