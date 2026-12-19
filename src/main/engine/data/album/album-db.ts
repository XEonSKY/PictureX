import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError } from '../../../../renderer/contracts'
import type { AppDatabase } from '../database'

/**
 * 相册包内的便携数据库集合。
 *
 * 相册数据目录（普通相册为 `.px`，关联相册为数据根 `link/<相册ID>`）下有三个库：
 * - `index.db`：权威索引（资产、标签、LQIP、设置镜像）；
 * - `sync.db` 已移除：序号、快照指针与计数改存 `index.db.meta`；
 * - `vectors.db`：向量索引缓存。
 *
 * `app.db` 仍是运行时索引：写操作后增量同步到 `index.db`；打开相册时若 `app.db`
 * 中该册为空，则从 `index.db` 恢复。`vectors.db` 是派生数据，
 * 允许重建，不参与跨库事务。
 */

/** 权威索引库文件名。 */
const INDEX_DB_NAME = 'index.db'

/** 向量缓存库文件名。 */
const VECTORS_DB_NAME = 'vectors.db'

/** 同时保持打开的相册库连接上限；超出后按最近最少使用关闭最旧的连接。 */
const MAX_OPEN_ALBUMS = 16

/** 写锁等待上限：共享目录上另一个设备的写入可能持续数秒。 */
const BUSY_TIMEOUT_MS = 5000

/** 已打开的相册库缓存，键为数据库绝对路径，迭代顺序即最近使用顺序。 */
const connections = new Map<string, DatabaseSync>()

/** 权威索引库结构（迁移与短连接复用）。 */
export const indexDatabaseSchema = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
    seq INTEGER PRIMARY KEY,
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
    meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    display_names TEXT NOT NULL DEFAULT '{}',
    origin TEXT NOT NULL,
    color TEXT,
    asset_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_tags (
    asset_seq INTEGER NOT NULL,
    tag_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (asset_seq, tag_id)
);

CREATE INDEX IF NOT EXISTS assets_added_idx ON assets (added_at DESC);
CREATE INDEX IF NOT EXISTS asset_tags_tag_idx ON asset_tags (tag_id);
`

/** 向量缓存库结构。 */
const vectorsDatabaseSchema = `
CREATE TABLE IF NOT EXISTS vector_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vectors (
    seq INTEGER PRIMARY KEY,
    model_id TEXT NOT NULL,
    dim INTEGER NOT NULL,
    quant TEXT NOT NULL,
    vec BLOB NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS vectors_model_idx ON vectors (model_id, dim, quant);
`

/** app.db 资产行。 */
interface AssetRow {
    seq: number
    seq_hex: string
    origin_device: string
    global_id: string
    storage_key: string
    filename: string
    ext: string
    mime: string
    kind: string
    size: number
    width: number
    height: number
    duration_ms: number | null
    sha256: string | null
    phash: string | null
    taken_at: number | null
    added_at: number
    deleted_at: number | null
    favorite: number
    meta_json: string
}

/** app.db 标签行。 */
interface TagRow {
    id: string
    name: string
    name_key: string
    display_name: string
    display_names: string
    origin: string
    color: string | null
    asset_count: number
    created_at: number
    updated_at: number
}

/**
 * 权威索引库路径。
 *
 * @param dataDir 相册数据目录
 * @returns `index.db` 绝对路径
 */
export function albumIndexDatabasePath(dataDir: string): string {
    return join(dataDir, INDEX_DB_NAME)
}

/**
 * 向量缓存库路径。
 *
 * @param dataDir 相册数据目录
 * @returns `vectors.db` 绝对路径
 */
export function albumVectorsDatabasePath(dataDir: string): string {
    return join(dataDir, VECTORS_DB_NAME)
}

/**
 * 打开（必要时创建）相册数据目录下的某个数据库，并确保结构。
 *
 * 所有相册库统一关闭 WAL、设定忙等待上限；写入由相册写入锁在应用层串行化。
 *
 * @param dataDir 相册数据目录
 * @param name 数据库文件名
 * @param schema 建表语句
 * @returns 数据库连接
 */
function openAlbumDatabaseFile(dataDir: string, name: string, schema: string): DatabaseSync {
    const path = join(dataDir, name)
    const cached = connections.get(path)
    if (cached) {
        // 触碰一次，把它移到 LRU 队列末尾。
        connections.delete(path)
        connections.set(path, cached)
        return cached
    }
    if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true })
    }
    const db = new DatabaseSync(path)
    try {
        db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`)
        db.exec('PRAGMA journal_mode = DELETE')
        db.exec('PRAGMA synchronous = NORMAL')
        db.exec(schema)
    } catch (error) {
        // 建表失败时先关闭句柄，避免占用文件导致后续备份或清理失败。
        db.close()
        throw error
    }
    connections.set(path, db)
    evictAlbumDatabases()
    return db
}

/**
 * 打开（必要时创建）相册权威索引库并确保结构。
 *
 * @param dataDir 相册数据目录
 * @returns 索引库连接
 */
export function openAlbumDatabase(dataDir: string): DatabaseSync {
    return openAlbumDatabaseFile(dataDir, INDEX_DB_NAME, indexDatabaseSchema)
}

/**
 * 打开（必要时创建）相册向量缓存库并确保结构。
 *
 * @param dataDir 相册数据目录
 * @returns 向量库连接
 */
export function openAlbumVectorsDatabase(dataDir: string): DatabaseSync {
    return openAlbumDatabaseFile(dataDir, VECTORS_DB_NAME, vectorsDatabaseSchema)
}

/**
 * 判断相册数据目录下是否已有权威索引库。
 *
 * @param dataDir 相册数据目录
 * @returns 存在返回 true
 */
export function albumIndexDatabaseExists(dataDir: string): boolean {
    return existsSync(albumIndexDatabasePath(dataDir))
}

/**
 * 按 LRU 关闭超出上限的相册库连接。
 *
 * @returns 无
 */
function evictAlbumDatabases(): void {
    while (connections.size > MAX_OPEN_ALBUMS) {
        const oldest: string | undefined = connections.keys().next().value
        if (oldest === undefined) {
            return
        }
        closeAlbumDatabaseByPath(oldest)
    }
}

/**
 * 当前保持打开的相册库连接数量，供诊断与测试观察缓存水位。
 *
 * @returns 连接数量
 */
export function albumDatabaseConnectionCount(): number {
    return connections.size
}

/**
 * 关闭并移除一个相册库连接。
 *
 * @param path 数据库绝对路径
 * @returns 无
 */
function closeAlbumDatabaseByPath(path: string): void {
    const db = connections.get(path)
    if (!db) {
        return
    }
    try {
        db.close()
    } catch {
        // 关闭失败不影响后续流程。
    }
    connections.delete(path)
}

/**
 * 关闭并移除相册的全部库连接（索引、同步、向量）。
 *
 * @param dataDir 相册数据目录
 * @returns 无
 */
export function closeAlbumDatabase(dataDir: string): void {
    for (const path of [albumIndexDatabasePath(dataDir), albumVectorsDatabasePath(dataDir)]) {
        closeAlbumDatabaseByPath(path)
    }
}

/**
 * 关闭全部相册库连接，供引擎退出时释放文件句柄。
 *
 * @returns 无
 */
export function closeAllAlbumDatabases(): void {
    for (const path of [...connections.keys()]) {
        closeAlbumDatabaseByPath(path)
    }
    connections.clear()
}

/**
 * 读取相册的数据目录。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 数据目录；相册不存在或未登记时返回 null
 */
export function albumDataDirOfId(database: AppDatabase, albumId: string): string | null {
    const row = database.prepare('SELECT data_dir FROM albums WHERE id = ?').get(albumId) as
        { data_dir: string } | undefined
    return row && row.data_dir.length > 0 ? row.data_dir : null
}

/**
 * 写一条 meta 键值。
 *
 * @param db 相册库
 * @param key 键
 * @param value 值
 * @returns 无
 */
function putMeta(db: DatabaseSync, key: string, value: string): void {
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

/**
 * 同步相册元信息（名称、计数与最大序号）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function syncAlbumMeta(database: AppDatabase, albumId: string): void {
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir) {
        return
    }
    const row = database.prepare('SELECT name, revision FROM albums WHERE id = ?').get(albumId) as
        { name: string; revision: number } | undefined
    if (!row) {
        return
    }
    const counts = database
        .prepare(
            `SELECT COUNT(*) AS assets,
                (SELECT COUNT(*) FROM tags WHERE album_id = ?) AS tags,
                0 AS links
             FROM assets WHERE album_id = ? AND deleted_at IS NULL`,
        )
        .get(albumId, albumId) as { assets: number; tags: number; links: number }
    const max = database
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM assets WHERE album_id = ?')
        .get(albumId) as { seq: number }
    const db = openAlbumDatabase(dataDir)
    // 只有内容真的变化才写：启动期为几十个相册重写相同的 meta 是纯 IO 浪费。
    const desired = new Map<string, string>([
        ['album_id', albumId],
        ['name', row.name],
        ['revision', String(row.revision)],
        ['max_asset_seq', String(max.seq)],
        ['counts', JSON.stringify(counts)],
    ])
    const existing = new Map(
        (
            db
                .prepare(
                    `SELECT key, value FROM meta
                     WHERE key IN ('album_id', 'name', 'revision', 'max_asset_seq', 'counts')`,
                )
                .all() as { key: string; value: string }[]
        ).map((item) => [item.key, item.value]),
    )
    const dirty = [...desired].filter(([key, value]) => existing.get(key) !== value)
    if (dirty.length === 0) {
        return
    }
    // 多键写入合并成一次事务：逐个 putMeta 各自自动提交时，慢盘开销大且崩溃会留半更新 meta（ENG-16）。
    db.exec('BEGIN IMMEDIATE')
    try {
        for (const [key, value] of dirty) {
            putMeta(db, key, value)
        }
        putMeta(db, 'updated_at', String(Date.now()))
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/**
 * 把一条资产行（含 LQIP）写入相册库；资产不存在时删除对应行。
 *
 * 调用方必须已经开启事务。
 *
 * @param database 应用数据库
 * @param db 相册库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 无
 */
function writeAlbumAsset(
    database: AppDatabase,
    db: DatabaseSync,
    albumId: string,
    seq: number,
): void {
    const asset = database
        .prepare(
            `SELECT seq, seq_hex, origin_device, global_id, storage_key, filename, ext, mime,
                    kind, size, width, height, duration_ms, sha256, phash, taken_at, added_at,
                    deleted_at, favorite, meta_json
             FROM assets WHERE album_id = ? AND seq = ?`,
        )
        .get(albumId, seq) as AssetRow | undefined
    if (!asset) {
        db.prepare('DELETE FROM assets WHERE seq = ?').run(seq)
        return
    }
    db.prepare(
        `INSERT OR REPLACE INTO assets (seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, duration_ms, sha256, phash,
            taken_at, added_at, deleted_at, favorite, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        asset.seq,
        asset.seq_hex,
        asset.origin_device,
        asset.global_id,
        asset.storage_key,
        asset.filename,
        asset.ext,
        asset.mime,
        asset.kind,
        asset.size,
        asset.width,
        asset.height,
        asset.duration_ms,
        asset.sha256,
        asset.phash,
        asset.taken_at,
        asset.added_at,
        asset.deleted_at,
        asset.favorite,
        asset.meta_json,
    )
}

/**
 * 同步单条资产；资产不存在时从相册库删除。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 无
 */
export function syncAlbumAsset(database: AppDatabase, albumId: string, seq: number): void {
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir) {
        return
    }
    const db = openAlbumDatabase(dataDir)
    db.exec('BEGIN IMMEDIATE')
    try {
        writeAlbumAsset(database, db, albumId, seq)
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/**
 * 批量同步资产（含 LQIP），整批只开一次事务。
 *
 * 批量重命名、回收站、收藏等操作一次会改动上百条，逐条 `BEGIN IMMEDIATE`
 * 在共享目录上会被写锁等待拖成秒级。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 资产序号列表
 * @returns 无
 */
export function syncAlbumAssets(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[],
): void {
    if (seqs.length === 0) {
        return
    }
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir) {
        return
    }
    const db = openAlbumDatabase(dataDir)
    db.exec('BEGIN IMMEDIATE')
    try {
        for (const seq of seqs) {
            writeAlbumAsset(database, db, albumId, seq)
        }
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/**
 * 同步相册的标签与资产关联。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function syncAlbumTags(database: AppDatabase, albumId: string): void {
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir) {
        return
    }
    const tags = database
        .prepare(
            `SELECT id, name, name_key, display_name, display_names, origin, color,
                    asset_count, created_at, updated_at
             FROM tags WHERE album_id = ?`,
        )
        .all(albumId) as unknown as TagRow[]
    const links = database
        .prepare('SELECT asset_seq, tag_id, created_at FROM asset_tags WHERE album_id = ?')
        .all(albumId) as { asset_seq: number; tag_id: string; created_at: number }[]
    const db = openAlbumDatabase(dataDir)
    db.exec('BEGIN IMMEDIATE')
    try {
        db.exec('DELETE FROM asset_tags')
        db.exec('DELETE FROM tags')
        const insertTag = db.prepare(
            `INSERT INTO tags (id, name, name_key, display_name, display_names, origin, color,
                asset_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const tag of tags) {
            insertTag.run(
                tag.id,
                tag.name,
                tag.name_key,
                tag.display_name,
                tag.display_names,
                tag.origin,
                tag.color,
                tag.asset_count,
                tag.created_at,
                tag.updated_at,
            )
        }
        const insertLink = db.prepare(
            'INSERT OR REPLACE INTO asset_tags (asset_seq, tag_id, created_at) VALUES (?, ?, ?)',
        )
        for (const link of links) {
            insertLink.run(link.asset_seq, link.tag_id, link.created_at)
        }
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/**
 * 从相册库恢复数据到 `app.db`。
 *
 * 仅在 `app.db` 中该相册没有资产时执行，避免覆盖运行时索引。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 恢复的资产数；未执行恢复时为 0
 */
export function importAlbumDatabase(database: AppDatabase, albumId: string): number {
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir || !albumIndexDatabaseExists(dataDir)) {
        return 0
    }
    const existing = database
        .prepare('SELECT COUNT(*) AS count FROM assets WHERE album_id = ?')
        .get(albumId) as { count: number }
    if (existing.count > 0) {
        return 0
    }
    const db = openAlbumDatabase(dataDir)
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'album_id'").get() as
        { value: string } | undefined
    if (meta && meta.value !== albumId) {
        return 0
    }
    const assets = db.prepare('SELECT * FROM assets').all() as unknown as AssetRow[]
    if (assets.length === 0) {
        return 0
    }
    const tags = db.prepare('SELECT * FROM tags').all() as unknown as TagRow[]
    const links = db.prepare('SELECT asset_seq, tag_id, created_at FROM asset_tags').all() as {
        asset_seq: number
        tag_id: string
        created_at: number
    }[]
    database.transaction((): void => {
        // 以主键 (album_id, seq) 做 upsert：`INSERT OR REPLACE` 在 global_id 撞车时会 delete+insert
        // 静默删掉另一个相册的同 ID 行，且绕过 deleted_at 触发器造成标签计数偏差（ENG-17）。
        const insertAsset = database.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id,
                storage_key, filename, ext, mime, kind, size, width, height, duration_ms, sha256,
                phash, taken_at, added_at, deleted_at, favorite, meta_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(album_id, seq) DO UPDATE SET
                seq_hex = excluded.seq_hex,
                origin_device = excluded.origin_device,
                global_id = excluded.global_id,
                storage_key = excluded.storage_key,
                filename = excluded.filename,
                ext = excluded.ext,
                mime = excluded.mime,
                kind = excluded.kind,
                size = excluded.size,
                width = excluded.width,
                height = excluded.height,
                duration_ms = excluded.duration_ms,
                sha256 = excluded.sha256,
                phash = excluded.phash,
                taken_at = excluded.taken_at,
                added_at = excluded.added_at,
                deleted_at = excluded.deleted_at,
                favorite = excluded.favorite,
                meta_json = excluded.meta_json`,
        )
        const globalIdOwner = database.prepare(
            'SELECT album_id, seq FROM assets WHERE global_id = ? AND NOT (album_id = ? AND seq = ?)',
        )
        for (const row of assets) {
            const owner = globalIdOwner.get(row.global_id, albumId, row.seq) as
                { album_id: string; seq: number } | undefined
            if (owner !== undefined) {
                // global_id 全库唯一：被别的 (album, seq) 占用时显式报错，绝不静默顶掉对方（ENG-17）。
                throw new AppError(
                    'CONFLICT',
                    `相册包资产 global_id 冲突：${row.global_id} 已被相册 ${owner.album_id} 的 #${String(owner.seq)} 占用`,
                )
            }
            insertAsset.run(
                albumId,
                row.seq,
                row.seq_hex,
                row.origin_device,
                row.global_id,
                row.storage_key,
                row.filename,
                row.ext,
                row.mime,
                row.kind,
                row.size,
                row.width,
                row.height,
                row.duration_ms,
                row.sha256,
                row.phash,
                row.taken_at,
                row.added_at,
                row.deleted_at,
                row.favorite,
                row.meta_json,
            )
        }
        const insertTag = database.prepare(
            `INSERT OR REPLACE INTO tags (album_id, id, name, name_key, display_name,
                display_names, origin, color, asset_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const tag of tags) {
            insertTag.run(
                albumId,
                tag.id,
                tag.name,
                tag.name_key,
                tag.display_name,
                tag.display_names,
                tag.origin,
                tag.color,
                tag.asset_count,
                tag.created_at,
                tag.updated_at,
            )
        }
        const insertLink = database.prepare(
            'INSERT OR REPLACE INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, ?)',
        )
        for (const link of links) {
            insertLink.run(albumId, link.asset_seq, link.tag_id, link.created_at)
        }
    })
    return assets.length
}
