import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AppDatabase } from '@picturex/core/db'
import { isNetworkPath } from '../utils/network-path'

/**
 * 相册级便携数据库。
 *
 * 位于相册数据目录（普通相册为 `.px`，关联相册为数据根 `link/<相册ID>`），
 * 保存资产索引、标签与 LQIP。`app.db` 仍是运行时索引：写操作后增量同步到
 * 相册库；打开相册时若 `app.db` 中该册为空，则从相册库恢复。
 */

/** 相册库文件名。 */
const ALBUM_DB_NAME = 'album.db'

/** 同时保持打开的相册库上限；超出后按最近最少使用关闭最旧的连接。 */
const MAX_OPEN_ALBUMS = 16

/** 写锁等待上限：共享目录上另一个设备的写入可能持续数秒。 */
const BUSY_TIMEOUT_MS = 5000

/** 已打开的相册库缓存，按数据目录去重，迭代顺序即最近使用顺序。 */
const connections = new Map<string, DatabaseSync>()

/** 相册库结构。 */
const albumDatabaseSchema = `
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

CREATE TABLE IF NOT EXISTS lqip (
    asset_seq INTEGER PRIMARY KEY,
    hash TEXT NOT NULL,
    color TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS assets_added_idx ON assets (added_at DESC);
CREATE INDEX IF NOT EXISTS asset_tags_tag_idx ON asset_tags (tag_id);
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
 * 相册库路径。
 *
 * @param dataDir 相册数据目录
 * @returns `album.db` 绝对路径
 */
export function albumDatabasePath(dataDir: string): string {
    return join(dataDir, ALBUM_DB_NAME)
}

/**
 * 打开（必要时创建）相册库并确保结构。
 *
 * @param dataDir 相册数据目录
 * @returns 相册库连接
 */
export function openAlbumDatabase(dataDir: string): DatabaseSync {
    const cached = connections.get(dataDir)
    if (cached) {
        // 触碰一次，把它移到 LRU 队列末尾。
        connections.delete(dataDir)
        connections.set(dataDir, cached)
        return cached
    }
    if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true })
    }
    const db = new DatabaseSync(albumDatabasePath(dataDir))
    // 多设备可能同时写同一相册库，先设定等待上限，再谈锁策略。
    db.exec(`PRAGMA busy_timeout = ${String(BUSY_TIMEOUT_MS)}`)
    // WAL 不适合网络文件系统：SQLite 依赖共享内存协调，跨机器会阻塞甚至损坏。
    db.exec(isNetworkPath(dataDir) ? 'PRAGMA journal_mode = DELETE' : 'PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(albumDatabaseSchema)
    connections.set(dataDir, db)
    evictAlbumDatabases()
    return db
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
        closeAlbumDatabase(oldest)
    }
}

/**
 * 当前保持打开的相册库数量，供诊断与测试观察缓存水位。
 *
 * @returns 连接数量
 */
export function albumDatabaseConnectionCount(): number {
    return connections.size
}

/**
 * 关闭并移除一个相册库连接。
 *
 * @param dataDir 相册数据目录
 * @returns 无
 */
export function closeAlbumDatabase(dataDir: string): void {
    const db = connections.get(dataDir)
    if (!db) {
        return
    }
    db.close()
    connections.delete(dataDir)
}

/**
 * 关闭全部相册库连接，供引擎退出时释放文件句柄。
 *
 * @returns 无
 */
export function closeAllAlbumDatabases(): void {
    for (const db of connections.values()) {
        try {
            db.close()
        } catch {
            // 关闭失败不影响退出流程。
        }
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
    putMeta(db, 'album_id', albumId)
    putMeta(db, 'name', row.name)
    putMeta(db, 'revision', String(row.revision))
    putMeta(db, 'max_asset_seq', String(max.seq))
    putMeta(db, 'counts', JSON.stringify(counts))
    putMeta(db, 'updated_at', String(Date.now()))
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
        db.prepare('DELETE FROM lqip WHERE asset_seq = ?').run(seq)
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
    const lqip = database
        .prepare(
            'SELECT hash, color, width, height, updated_at FROM asset_lqip WHERE album_id = ? AND asset_seq = ?',
        )
        .get(albumId, seq) as
        | { hash: string; color: string; width: number; height: number; updated_at: number }
        | undefined
    if (lqip) {
        db.prepare(
            'INSERT OR REPLACE INTO lqip (asset_seq, hash, color, width, height, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(seq, lqip.hash, lqip.color, lqip.width, lqip.height, lqip.updated_at)
    } else {
        db.prepare('DELETE FROM lqip WHERE asset_seq = ?').run(seq)
    }
}

/**
 * 同步单条资产（含 LQIP）；资产不存在时从相册库删除。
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
    if (!dataDir || !existsSync(albumDatabasePath(dataDir))) {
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
    const lqips = db
        .prepare('SELECT asset_seq, hash, color, width, height, updated_at FROM lqip')
        .all() as {
        asset_seq: number
        hash: string
        color: string
        width: number
        height: number
        updated_at: number
    }[]
    database.transaction((): void => {
        const insertAsset = database.prepare(
            `INSERT OR REPLACE INTO assets (album_id, seq, seq_hex, origin_device, global_id,
                storage_key, filename, ext, mime, kind, size, width, height, duration_ms, sha256,
                phash, taken_at, added_at, deleted_at, favorite, meta_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const row of assets) {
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
        const insertLqip = database.prepare(
            `INSERT OR REPLACE INTO asset_lqip (album_id, asset_seq, hash, color, width, height, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const row of lqips) {
            insertLqip.run(
                albumId,
                row.asset_seq,
                row.hash,
                row.color,
                row.width,
                row.height,
                row.updated_at,
            )
        }
    })
    return assets.length
}
