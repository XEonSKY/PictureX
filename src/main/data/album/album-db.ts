import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError } from '../../../renderer/contracts'
import { coreLogger } from '../util/logger'
import { queryInChunks } from '../util/in-chunks'
import { createSystemMessage } from '../../system/messages'
import type { AppDatabase } from '../database'
import { createAssetId, formatSeq } from '../id'
import { readAlbumIndexJson, updateAlbumIndexJson } from './index-json'
import { nowSeconds, toUnixSeconds } from '../util/time'

/**
 * 相册包内的便携数据库集合。
 *
 * 相册数据目录（普通相册为 `.px`，关联相册为数据根 `link/<相册ID>`）下只有：
 * - `index.db`：权威文件索引（files、file_exts、tags、file_tags）；
 * - `index.json`：相册设置、序号、快照指针与计数；
 * - `sync.db` / `vectors.db` 已移除。
 *
 * `app.db` 仍是运行时索引：写操作后增量同步到 `index.db`；打开相册时若 `app.db`
 * 中该册为空，则从 `index.db` 恢复。
 */

/** 权威索引库文件名。 */
const INDEX_DB_NAME = 'index.db'

/** 同时保持打开的相册库连接上限；超出后按最近最少使用关闭最旧的连接。 */
const MAX_OPEN_ALBUMS = 16

/** 写锁等待上限：共享目录上另一个设备的写入可能持续数秒。 */
const BUSY_TIMEOUT_MS = 5000

/** outbox 重试退避上限（毫秒）。 */
const MAX_OUTBOX_RETRY_DELAY_MS = 5000

/** 单轮连续失败达到该次数后停止定时重试，保留持久化 outbox 等下次启动重放。 */
const MAX_OUTBOX_RETRY_ATTEMPTS = 10

/** 已打开的相册库缓存，键为数据库绝对路径，迭代顺序即最近使用顺序。 */
const connections = new Map<string, DatabaseSync>()

/** 权威索引库结构（迁移与短连接复用）。 */
const indexDatabaseSchema = `
CREATE TABLE IF NOT EXISTS files (
    file_id INTEGER PRIMARY KEY,
    storage_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    deleted_at INTEGER,
    favorite INTEGER NOT NULL DEFAULT 0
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
    asset_count INTEGER NOT NULL DEFAULT 0,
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

CREATE INDEX IF NOT EXISTS files_added_idx ON files (added_at DESC);
CREATE INDEX IF NOT EXISTS file_tags_tag_idx ON file_tags (tag_id);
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
function albumIndexDatabasePath(dataDir: string): string {
    return join(dataDir, INDEX_DB_NAME)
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
        migrateLegacyIndexSchema(db)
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
 * 把旧版 index.db（assets/asset_tags/meta）转换为新版 files/file_exts/file_tags/tags。
 *
 * 旧库先整体备份到 `backup/legacy/index-v0.db`，再在同一事务内重建新表，
 * 旧 tag 文本 ID 按 name_key 映射为相册内自增 tag_id。时间字段统一转为秒。
 *
 * @param db 已打开的相册索引库连接
 * @returns 无
 */
function migrateLegacyIndexSchema(db: DatabaseSync): void {
    const oldAssets = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'assets'")
        .get() as { ok: number } | undefined
    if (!oldAssets) {
        return
    }
    const info = db.prepare('PRAGMA database_list').all() as { file: string }[]
    const dbFile = info[0]?.file ?? ''
    if (dbFile.length > 0) {
        const backupDir = join(dirname(dbFile), 'backup', 'legacy')
        const backupPath = join(backupDir, 'index-v0.db')
        if (!existsSync(backupPath)) {
            mkdirSync(backupDir, { recursive: true })
            db.prepare('VACUUM INTO ?').run(backupPath)
        }
    }
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('BEGIN IMMEDIATE')
    try {
        const hasTags = db
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'tags'")
            .get() as { ok: number } | undefined
        const oldTags = hasTags
            ? (db
                  .prepare(
                      `SELECT id, name, name_key, display_name, display_names, color,
                          asset_count, created_at, updated_at FROM tags ORDER BY id`,
                  )
                  .all() as {
                  id: string
                  name: string
                  name_key: string
                  display_name: string
                  display_names: string
                  color: string | null
                  asset_count: number
                  created_at: number
                  updated_at: number
              }[])
            : []
        db.exec('ALTER TABLE assets RENAME TO legacy_assets')
        db.exec('ALTER TABLE asset_tags RENAME TO legacy_asset_tags')
        if (hasTags) {
            db.exec('ALTER TABLE tags RENAME TO legacy_tags')
        }
        db.exec('DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS lqip')
        db.exec(indexDatabaseSchema)
        db.exec(`
            INSERT INTO files (file_id, storage_key, filename, mime, kind, size, added_at, deleted_at, favorite)
            SELECT seq, storage_key, filename, mime, kind, size,
                CASE WHEN added_at > 100000000000 THEN CAST(added_at / 1000 AS INTEGER) ELSE added_at END,
                CASE WHEN deleted_at IS NULL THEN NULL WHEN deleted_at > 100000000000 THEN CAST(deleted_at / 1000 AS INTEGER) ELSE deleted_at END,
                favorite
            FROM legacy_assets;
            INSERT INTO file_exts (file_id, width, height, duration_ms, sha256, phash, taken_at, meta_json)
            SELECT seq, width, height, duration_ms, sha256, phash,
                CASE WHEN taken_at IS NULL THEN NULL WHEN taken_at > 100000000000 THEN CAST(taken_at / 1000 AS INTEGER) ELSE taken_at END,
                COALESCE(meta_json, '{}')
            FROM legacy_assets;
        `)
        const insertTag = db.prepare(
            `INSERT OR IGNORE INTO tags (name, name_key, display_name, display_names, color, asset_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (const tag of oldTags) {
            insertTag.run(
                tag.name,
                tag.name_key,
                tag.display_name,
                tag.display_names,
                tag.color,
                tag.asset_count,
                toUnixSeconds(tag.created_at),
                toUnixSeconds(tag.updated_at),
            )
        }
        if (hasTags) {
            db.exec(`
                INSERT OR IGNORE INTO file_tags (file_id, tag_id, created_at)
                SELECT l.asset_seq, n.tag_id,
                    CASE WHEN l.created_at > 100000000000
                        THEN CAST(l.created_at / 1000 AS INTEGER) ELSE l.created_at END
                FROM legacy_asset_tags l
                JOIN legacy_tags o ON o.id = l.tag_id
                JOIN tags n ON n.name_key = o.name_key
            `)
        }
        db.exec('DROP TABLE legacy_asset_tags; DROP TABLE legacy_assets')
        if (hasTags) {
            db.exec('DROP TABLE legacy_tags')
        }
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
    db.exec('PRAGMA foreign_keys = ON')
}

/**
 * 打开（必要时创建）相册权威索引库并确保结构。
 *
 * @param dataDir 相册数据目录
 * @returns 索引库连接
 */
export function openAlbumDatabase(dataDir: string): DatabaseSync {
    try {
        readAlbumIndexJson(dataDir)
    } catch {
        // 测试或临时索引库可能没有 index.json；设置同步按需创建。
    }
    return openAlbumDatabaseFile(dataDir, INDEX_DB_NAME, indexDatabaseSchema)
}

/**
 * 判断相册数据目录下是否已有权威索引库。
 *
 * @param dataDir 相册数据目录
 * @returns 存在返回 true
 */
function albumIndexDatabaseExists(dataDir: string): boolean {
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
 * 关闭并移除相册的索引库连接。
 *
 * @param dataDir 相册数据目录
 * @returns 无
 */
export function closeAlbumDatabase(dataDir: string): void {
    closeAlbumDatabaseByPath(albumIndexDatabasePath(dataDir))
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
function albumDataDirOfId(database: AppDatabase, albumId: string): string | null {
    const row = database.prepare('SELECT data_dir FROM albums WHERE id = ?').get(albumId) as
        { data_dir: string } | undefined
    return row && row.data_dir.length > 0 ? row.data_dir : null
}

/**
 * 同步相册元信息（名称、计数与最大序号）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
function applyAlbumMetaSync(database: AppDatabase, albumId: string): void {
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir) {
        return
    }
    const row = database
        .prepare('SELECT name, revision, pixiv_mode, cover_seq FROM albums WHERE id = ?')
        .get(albumId) as
        { name: string; revision: number; pixiv_mode: number; cover_seq: number | null } | undefined
    if (!row) {
        return
    }
    const counts = database
        .prepare(
            `SELECT COUNT(*) AS files,
                (SELECT COUNT(*) FROM tags WHERE album_id = ?) AS tags
             FROM assets WHERE album_id = ? AND deleted_at IS NULL`,
        )
        .get(albumId, albumId) as { files: number; tags: number }
    const max = database
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM assets WHERE album_id = ?')
        .get(albumId) as { seq: number }
    updateAlbumIndexJson(dataDir, (current) => ({
        ...current,
        name: row.name,
        revision: row.revision,
        pixivMode: row.pixiv_mode === 1,
        coverFileId: row.cover_seq,
        maxFileId: Math.max(current.maxFileId, max.seq),
        counts,
    }))
}

/**
 * 把一批资产行写入相册库；传入的 ids 不存在时删除对应行。
 *
 * 批量读取 + 单条预编译语句：避免每条资产各准备一次 SQL，也避免 N 次查询。
 *
 * @param database 应用数据库
 * @param db 相册库
 * @param albumId 相册 ID
 * @param seqs 资产序号列表
 * @returns 无
 */
function writeAlbumAssets(
    database: AppDatabase,
    db: DatabaseSync,
    albumId: string,
    seqs: readonly number[],
): void {
    if (seqs.length === 0) {
        return
    }
    const uniqueSeqs = [...new Set(seqs)]
    const rows = queryInChunks(
        uniqueSeqs,
        (placeholders, batch) =>
            database
                .prepare(
                    `SELECT seq, seq_hex, origin_device, global_id, storage_key, filename, ext, mime,
                        kind, size, width, height, duration_ms, sha256, phash, taken_at, added_at,
                        deleted_at, favorite, meta_json
                 FROM assets WHERE album_id = ? AND seq IN (${placeholders})`,
                )
                .all(albumId, ...batch) as unknown as AssetRow[],
    ).flat()
    const bySeq = new Map(rows.map((row) => [row.seq, row]))
    const upsert = db.prepare(
        `INSERT OR REPLACE INTO files (file_id, storage_key, filename, mime, kind, size,
            added_at, deleted_at, favorite)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const upsertExt = db.prepare(
        `INSERT OR REPLACE INTO file_exts (file_id, width, height, duration_ms, sha256, phash,
            taken_at, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const removeExt = db.prepare('DELETE FROM file_exts WHERE file_id = ?')
    const remove = db.prepare('DELETE FROM files WHERE file_id = ?')
    for (const seq of uniqueSeqs) {
        const asset = bySeq.get(seq)
        if (!asset) {
            removeExt.run(seq)
            remove.run(seq)
            continue
        }
        upsert.run(
            asset.seq,
            asset.storage_key,
            asset.filename,
            asset.mime,
            asset.kind,
            asset.size,
            toUnixSeconds(asset.added_at),
            asset.deleted_at === null ? null : toUnixSeconds(asset.deleted_at),
            asset.favorite,
        )
        upsertExt.run(
            asset.seq,
            asset.width,
            asset.height,
            asset.duration_ms,
            asset.sha256,
            asset.phash,
            asset.taken_at === null ? null : toUnixSeconds(asset.taken_at),
            asset.meta_json,
        )
    }
}

/**
 * 批量同步资产，整批只开一次事务。
 *
 * 批量重命名、回收站、收藏等操作一次会改动上百条，逐条 `BEGIN IMMEDIATE`
 * 在共享目录上会被写锁等待拖成秒级。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 资产序号列表
 * @returns 无
 */
function applyAlbumAssetsSync(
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
        writeAlbumAssets(database, db, albumId, seqs)
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/** 标签同步范围：缺省为整册全量；给出变更的 seq/tagId 时只比对受影响的行。 */
export interface AlbumTagSyncScope {
    /** 发生标签变更的资产序号 */
    readonly seqs?: readonly number[]
    /** 发生改名/删除/合并的标签 ID */
    readonly tagIds?: readonly string[]
}

/**
 * 同步相册的标签与资产关联。
 *
 * 给出变更范围时只读取并比对受影响的标签/关联行，避免每次打标签都全表扫描两个库；
 * 未给出范围（导入完成、Pixiv 同步、标签重命名等）时仍做整册差异同步。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param scope 可选变更范围
 * @returns 无
 */
function applyAlbumTagsSync(
    database: AppDatabase,
    albumId: string,
    scope?: AlbumTagSyncScope,
): void {
    const dataDir = albumDataDirOfId(database, albumId)
    if (!dataDir) {
        return
    }
    const db = openAlbumDatabase(dataDir)
    const tags = database
        .prepare(
            `SELECT id, name, name_key, display_name, display_names, color, asset_count,
                created_at, updated_at FROM tags WHERE album_id = ?`,
        )
        .all(albumId) as unknown as TagRow[]
    const scopeSeqs = [...new Set(scope?.seqs ?? [])]
    const scopeTagIds = [...new Set(scope?.tagIds ?? [])]
    const scoped = scopeSeqs.length > 0 || scopeTagIds.length > 0
    const tagsById = new Map(tags.map((tag) => [tag.id, tag]))
    /** 给定范围时只重算/读取受影响的标签与关联，避免每次打标签全册重写。 */
    const touchedTagNameKeys = scoped
        ? new Set(
              scopeTagIds
                  .map((tagId) => tagsById.get(tagId)?.name_key)
                  .filter((key): key is string => key !== undefined),
          )
        : null
    const links = scoped
        ? (() => {
              const merged = new Map<
                  string,
                  { asset_seq: number; tag_id: string; created_at: number }
              >()
              const addRows = (
                  rows: { asset_seq: number; tag_id: string; created_at: number }[],
              ): void => {
                  for (const row of rows) {
                      merged.set(`${String(row.asset_seq)}:${row.tag_id}`, row)
                  }
              }
              if (scopeSeqs.length > 0) {
                  addRows(
                      queryInChunks(scopeSeqs, (placeholders, batch) =>
                          database
                              .prepare(
                                  `SELECT asset_seq, tag_id, created_at FROM asset_tags
                                   WHERE album_id = ? AND asset_seq IN (${placeholders})`,
                              )
                              .all(albumId, ...batch),
                      ).flat() as unknown as {
                          asset_seq: number
                          tag_id: string
                          created_at: number
                      }[],
                  )
              }
              if (scopeTagIds.length > 0) {
                  addRows(
                      queryInChunks(scopeTagIds, (placeholders, batch) =>
                          database
                              .prepare(
                                  `SELECT asset_seq, tag_id, created_at FROM asset_tags
                                   WHERE album_id = ? AND tag_id IN (${placeholders})`,
                              )
                              .all(albumId, ...batch),
                      ).flat() as unknown as {
                          asset_seq: number
                          tag_id: string
                          created_at: number
                      }[],
                  )
              }
              return [...merged.values()]
          })()
        : (database
              .prepare('SELECT asset_seq, tag_id, created_at FROM asset_tags WHERE album_id = ?')
              .all(albumId) as { asset_seq: number; tag_id: string; created_at: number }[])
    db.exec('BEGIN IMMEDIATE')
    try {
        const existingTags = db.prepare('SELECT tag_id, name_key FROM tags').all() as {
            tag_id: number
            name_key: string
        }[]
        const existingByName = new Map(existingTags.map((tag) => [tag.name_key, tag.tag_id]))
        const desiredNameKeys = new Set(tags.map((tag) => tag.name_key))
        const deleteTag = db.prepare('DELETE FROM tags WHERE tag_id = ?')
        const deleteLinksOfTag = db.prepare('DELETE FROM file_tags WHERE tag_id = ?')
        for (const old of existingTags) {
            if (!desiredNameKeys.has(old.name_key)) {
                deleteLinksOfTag.run(old.tag_id)
                deleteTag.run(old.tag_id)
                existingByName.delete(old.name_key)
            }
        }
        const insertTag = db.prepare(
            `INSERT INTO tags (name, name_key, display_name, display_names, color, asset_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        const updateTag = db.prepare(
            `UPDATE tags SET name = ?, display_name = ?, display_names = ?, color = ?,
                asset_count = ?, created_at = ?, updated_at = ? WHERE tag_id = ?`,
        )
        const appTagKey = new Map<string, string>()
        for (const tag of tags) {
            appTagKey.set(tag.id, tag.name_key)
            if (touchedTagNameKeys !== null && !touchedTagNameKeys.has(tag.name_key)) {
                continue
            }
            const existingId = existingByName.get(tag.name_key)
            const args = [
                tag.name,
                tag.display_name,
                tag.display_names,
                tag.color,
                tag.asset_count,
                toUnixSeconds(tag.created_at),
                toUnixSeconds(tag.updated_at),
            ] as const
            if (existingId === undefined) {
                const result = insertTag.run(tag.name, tag.name_key, ...args.slice(1))
                existingByName.set(tag.name_key, Number(result.lastInsertRowid))
            } else {
                updateTag.run(...args, existingId)
            }
        }
        const desiredLinks = new Map<string, { fileId: number; tagId: number; createdAt: number }>()
        for (const link of links) {
            const nameKey = appTagKey.get(link.tag_id)
            const tagId = nameKey === undefined ? undefined : existingByName.get(nameKey)
            if (tagId !== undefined) {
                desiredLinks.set(`${String(link.asset_seq)}:${String(tagId)}`, {
                    fileId: link.asset_seq,
                    tagId,
                    createdAt: toUnixSeconds(link.created_at),
                })
            }
        }
        const existingLinks = scoped
            ? (() => {
                  const merged = new Map<string, { file_id: number; tag_id: number }>()
                  const addRows = (rows: { file_id: number; tag_id: number }[]): void => {
                      for (const row of rows) {
                          merged.set(`${String(row.file_id)}:${String(row.tag_id)}`, row)
                      }
                  }
                  if (scopeSeqs.length > 0) {
                      addRows(
                          queryInChunks(scopeSeqs, (placeholders, batch) =>
                              db
                                  .prepare(
                                      `SELECT file_id, tag_id FROM file_tags WHERE file_id IN (${placeholders})`,
                                  )
                                  .all(...batch),
                          ).flat() as unknown as { file_id: number; tag_id: number }[],
                      )
                  }
                  const affectedIndexTagIds = scopeTagIds
                      .map((tagId) => {
                          const key = tagsById.get(tagId)?.name_key
                          return key === undefined ? undefined : existingByName.get(key)
                      })
                      .filter((value): value is number => value !== undefined)
                  if (affectedIndexTagIds.length > 0) {
                      addRows(
                          queryInChunks(affectedIndexTagIds, (placeholders, batch) =>
                              db
                                  .prepare(
                                      `SELECT file_id, tag_id FROM file_tags WHERE tag_id IN (${placeholders})`,
                                  )
                                  .all(...batch),
                          ).flat() as unknown as { file_id: number; tag_id: number }[],
                      )
                  }
                  return [...merged.values()]
              })()
            : (db.prepare('SELECT file_id, tag_id FROM file_tags').all() as {
                  file_id: number
                  tag_id: number
              }[])
        const deleteLink = db.prepare('DELETE FROM file_tags WHERE file_id = ? AND tag_id = ?')
        for (const old of existingLinks) {
            if (!desiredLinks.has(`${String(old.file_id)}:${String(old.tag_id)}`)) {
                deleteLink.run(old.file_id, old.tag_id)
            }
        }
        const upsertLink = db.prepare(
            'INSERT OR REPLACE INTO file_tags (file_id, tag_id, created_at) VALUES (?, ?, ?)',
        )
        for (const link of desiredLinks.values()) {
            upsertLink.run(link.fileId, link.tagId, link.createdAt)
        }
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }
}

/** outbox 变更种类。 */
type OutboxKind = 'asset' | 'tags' | 'meta'

/** 每个应用数据库连接对应的待同步队列。 */
interface OutboxQueueState {
    readonly database: AppDatabase
    readonly assets: Map<string, Set<number>>
    readonly tags: Set<string>
    /** 带范围的标签变更：按相册记录需要增量同步的 seq/tagId */
    readonly tagDetails: Map<string, { seqs: Set<number>; tagIds: Set<string> }>
    readonly meta: Set<string>
    scheduled: boolean
    flushing: boolean
    retryTimer: ReturnType<typeof setTimeout> | null
    /** 连续失败次数，用于指数退避与告警阈值 */
    failures: number
    /** 当前重试延迟（毫秒） */
    retryDelayMs: number
    /** 本轮连续失败是否已经写过系统消息 */
    notified: boolean
}

/** 按数据库连接隔离的合并同步状态；同一进程测试多库时互不干扰。 */
const outboxQueues = new WeakMap<AppDatabase, OutboxQueueState>()

/**
 * 获取或初始化某连接的同步队列。
 *
 * @param database 应用数据库
 * @returns 队列状态
 */
function outboxStateOf(database: AppDatabase): OutboxQueueState {
    const existing = outboxQueues.get(database)
    if (existing) {
        return existing
    }
    const created: OutboxQueueState = {
        database,
        assets: new Map(),
        tags: new Set(),
        tagDetails: new Map(),
        meta: new Set(),
        scheduled: false,
        flushing: false,
        retryTimer: null,
        failures: 0,
        retryDelayMs: 100,
        notified: false,
    }
    outboxQueues.set(database, created)
    return created
}

/**
 * 安排一次宏任务合并刷新：同一 tick 内的多次变更合并为一次相册库事务，
 * 用 setImmediate 而不是微任务，让出事件循环给窗口/IPC/协议请求。
 *
 * @param state 队列状态
 * @returns 无
 */
function scheduleOutboxFlush(state: OutboxQueueState): void {
    if (state.scheduled || state.flushing) {
        return
    }
    state.scheduled = true
    setImmediate(() => {
        state.scheduled = false
        flushOutboxState(state)
    })
}

/**
 * 登记一批持久化脏记录并加入内存合并队列。
 *
 * 持久化行在单个事务内批量写入，避免批量操作时逐条自动提交造成上万次 WAL 写。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param kind 变更种类
 * @param seqs 资产序号（非 asset 类只取首元素 0）
 * @returns 无
 */
function recordOutboxBatch(
    database: AppDatabase,
    albumId: string,
    kind: OutboxKind,
    seqs: readonly number[],
): void {
    if (seqs.length === 0) {
        return
    }
    try {
        const now = nowSeconds()
        database.transaction(() => {
            const statement = database.prepare(
                'INSERT OR REPLACE INTO album_sync_outbox (album_id, kind, seq, created_at) VALUES (?, ?, ?, ?)',
            )
            for (const seq of seqs) {
                statement.run(albumId, kind, seq, now)
            }
        })
    } catch {
        // 仅内存数据库/测试裸库可能没有 outbox 表：退化为内存合并，不阻断写入。
    }
    const state = outboxStateOf(database)
    if (kind === 'asset') {
        let set = state.assets.get(albumId)
        if (!set) {
            set = new Set()
            state.assets.set(albumId, set)
        }
        for (const seq of seqs) {
            set.add(seq)
        }
    } else if (kind === 'tags') {
        state.tags.add(albumId)
    } else {
        state.meta.add(albumId)
    }
    scheduleOutboxFlush(state)
}

/**
 * 登记单条持久化脏记录并加入内存合并队列。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param kind 变更种类
 * @param seq 资产序号；tags/meta 为 0
 * @returns 无
 */
function recordOutbox(
    database: AppDatabase,
    albumId: string,
    kind: OutboxKind,
    seq: number = 0,
): void {
    recordOutboxBatch(database, albumId, kind, [seq])
}

/**
 * 删除已成功物化的 outbox 行。
 *
 * @param database 应用数据库
 * @param kind 变更种类
 * @param albumId 相册 ID
 * @param seqs 资产序号集合；缺省删除该相册该种类的全部行
 * @returns 无
 */
function clearOutboxRows(
    database: AppDatabase,
    kind: OutboxKind,
    albumId: string,
    seqs?: ReadonlySet<number>,
): void {
    try {
        // 整批包进一个事务：上万 sequel 的逐行自动提交会把批量同步拖成数秒。
        database.transaction(() => {
            if (seqs === undefined) {
                database
                    .prepare('DELETE FROM album_sync_outbox WHERE kind = ? AND album_id = ?')
                    .run(kind, albumId)
                return
            }
            const statement = database.prepare(
                'DELETE FROM album_sync_outbox WHERE kind = ? AND album_id = ? AND seq = ?',
            )
            for (const seq of seqs) {
                statement.run(kind, albumId, seq)
            }
        })
    } catch {
        // 忽略清理失败：残留行下次启动重放仍幂等。
    }
}

/**
 * 执行合并队列中的同步；单相册失败会保留脏标记并按指数退避重试。
 *
 * @param state 队列状态
 * @returns 无
 */
function flushOutboxState(state: OutboxQueueState): void {
    if (state.flushing) {
        return
    }
    if (state.retryTimer !== null) {
        clearTimeout(state.retryTimer)
        state.retryTimer = null
    }
    if (
        state.assets.size === 0 &&
        state.tags.size === 0 &&
        state.tagDetails.size === 0 &&
        state.meta.size === 0
    ) {
        return
    }
    state.flushing = true
    const assetBatch = new Map(state.assets)
    const tagBatch = new Set(state.tags)
    const tagDetailBatch = new Map(state.tagDetails)
    const metaBatch = new Set(state.meta)
    state.assets.clear()
    state.tags.clear()
    state.tagDetails.clear()
    state.meta.clear()
    const failures: string[] = []
    const database = state.database
    /** 把失败原因压成单行短文本，避免日志与系统消息过长。 */
    const describeFailure = (error: unknown): string =>
        error instanceof Error ? error.message : String(error)
    for (const [albumId, seqs] of assetBatch) {
        try {
            applyAlbumAssetsSync(database, albumId, [...seqs])
            clearOutboxRows(database, 'asset', albumId, seqs)
        } catch (error) {
            failures.push(`asset:${albumId}:${describeFailure(error)}`)
            let target = state.assets.get(albumId)
            if (!target) {
                target = new Set()
                state.assets.set(albumId, target)
            }
            for (const seq of seqs) {
                target.add(seq)
            }
        }
    }
    for (const albumId of tagBatch) {
        try {
            applyAlbumTagsSync(database, albumId)
            clearOutboxRows(database, 'tags', albumId)
        } catch (error) {
            failures.push(`tags:${albumId}:${describeFailure(error)}`)
            state.tags.add(albumId)
        }
    }
    for (const [albumId, detail] of tagDetailBatch) {
        if (tagBatch.has(albumId)) {
            // 整册同步已覆盖本次增量范围。
            continue
        }
        try {
            applyAlbumTagsSync(database, albumId, {
                seqs: [...detail.seqs],
                tagIds: [...detail.tagIds],
            })
            clearOutboxRows(database, 'tags', albumId)
        } catch (error) {
            failures.push(`tags:${albumId}:${describeFailure(error)}`)
            let target = state.tagDetails.get(albumId)
            if (!target) {
                target = { seqs: new Set(), tagIds: new Set() }
                state.tagDetails.set(albumId, target)
            }
            for (const seq of detail.seqs) {
                target.seqs.add(seq)
            }
            for (const tagId of detail.tagIds) {
                target.tagIds.add(tagId)
            }
        }
    }
    for (const albumId of metaBatch) {
        try {
            applyAlbumMetaSync(database, albumId)
            clearOutboxRows(database, 'meta', albumId)
        } catch (error) {
            failures.push(`meta:${albumId}:${describeFailure(error)}`)
            state.meta.add(albumId)
        }
    }
    state.flushing = false
    if (failures.length > 0) {
        state.failures += 1
        const delayMs = state.retryDelayMs
        // 100ms → 200ms → … 上限 5s：磁盘/网络盘短暂不可用时不再每 100ms 空转重试。
        state.retryDelayMs = Math.min(MAX_OUTBOX_RETRY_DELAY_MS, state.retryDelayMs * 2)
        coreLogger.warn('Album index sync failed; will retry', {
            attempt: state.failures,
            delayMs,
            failures: failures.slice(0, 3),
        })
        if (state.failures >= 3 && !state.notified) {
            state.notified = true
            try {
                createSystemMessage(database, {
                    kind: 'system',
                    level: 'error',
                    title: '相册索引同步失败',
                    body: `相册索引写盘连续失败 ${String(state.failures)} 次，将自动按退避间隔重试：${failures[0] ?? ''}`,
                })
            } catch {
                // 消息表不可用（例如测试裸库）时只保留日志。
            }
        }
        if (state.failures >= MAX_OUTBOX_RETRY_ATTEMPTS) {
            // 连续失败太多次：保留脏标记与持久化 outbox，等下次启动重放，避免无限定时重试。
            coreLogger.error('Album index sync gave up after repeated failures', {
                attempts: state.failures,
                failures: failures.slice(0, 3),
            })
            state.retryDelayMs = 100
            return
        }
        state.retryTimer = setTimeout(() => {
            state.retryTimer = null
            flushOutboxState(state)
        }, delayMs)
        state.retryTimer.unref?.()
        return
    }
    // 本轮全部成功：重置退避与告警状态。
    state.failures = 0
    state.retryDelayMs = 100
    state.notified = false
    if (
        state.assets.size > 0 ||
        state.tags.size > 0 ||
        state.tagDetails.size > 0 ||
        state.meta.size > 0
    ) {
        scheduleOutboxFlush(state)
    }
}

/**
 * 登记单条资产变更并合并写入相册索引库。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 无
 */
export function syncAlbumAsset(database: AppDatabase, albumId: string, seq: number): void {
    recordOutbox(database, albumId, 'asset', seq)
}

/**
 * 批量登记资产变更；同一 tick 内多次调用会合并为每相册一次事务。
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
    // 一次事务批量登记，避免上万条 seq 逐条自动提交。
    recordOutboxBatch(database, albumId, 'asset', seqs)
}

/**
 * 登记相册标签同步；实际差异同步在宏任务合并窗口后执行。
 *
 * 给出 scope 时只登记受影响的 seq/tagId 做增量同步；缺省整册同步。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param scope 可选变更范围
 * @returns 无
 */
export function syncAlbumTags(
    database: AppDatabase,
    albumId: string,
    scope?: AlbumTagSyncScope,
): void {
    const seqs = scope?.seqs ?? []
    const tagIds = scope?.tagIds ?? []
    if (seqs.length === 0 && tagIds.length === 0) {
        recordOutbox(database, albumId, 'tags')
        return
    }
    try {
        const now = nowSeconds()
        database.transaction(() => {
            database
                .prepare(
                    'INSERT OR REPLACE INTO album_sync_outbox (album_id, kind, seq, created_at) VALUES (?, ?, ?, ?)',
                )
                .run(albumId, 'tags', 0, now)
        })
    } catch {
        // 裸库无 outbox 表时退化为内存合并。
    }
    const state = outboxStateOf(database)
    let detail = state.tagDetails.get(albumId)
    if (!detail) {
        detail = { seqs: new Set(), tagIds: new Set() }
        state.tagDetails.set(albumId, detail)
    }
    for (const seq of seqs) {
        detail.seqs.add(seq)
    }
    for (const tagId of tagIds) {
        detail.tagIds.add(tagId)
    }
    scheduleOutboxFlush(state)
}

/**
 * 登记相册元信息同步；实际写盘在微任务合并窗口后执行。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function syncAlbumMeta(database: AppDatabase, albumId: string): void {
    recordOutbox(database, albumId, 'meta')
}

/**
 * 立即同步冲刷某连接的 outbox（退出、关闭连接或需要读后一致时调用）。
 *
 * @param database 应用数据库
 * @returns 无
 */
export function flushAlbumSyncOutbox(database: AppDatabase): void {
    const state = outboxQueues.get(database)
    if (!state) {
        return
    }
    if (state.retryTimer !== null) {
        clearTimeout(state.retryTimer)
        state.retryTimer = null
    }
    flushOutboxState(state)
}

/**
 * 启动时重放持久化 outbox，恢复上次崩溃/退出前尚未物化的相册索引变更。
 *
 * @param database 应用数据库
 * @returns 无
 */
export function replayAlbumSyncOutbox(database: AppDatabase): void {
    let rows: { album_id: string; kind: string; seq: number }[] = []
    try {
        rows = database
            .prepare('SELECT album_id, kind, seq FROM album_sync_outbox')
            .all() as unknown as { album_id: string; kind: string; seq: number }[]
    } catch {
        return
    }
    if (rows.length === 0) {
        return
    }
    const state = outboxStateOf(database)
    for (const row of rows) {
        if (row.kind === 'asset') {
            let set = state.assets.get(row.album_id)
            if (!set) {
                set = new Set()
                state.assets.set(row.album_id, set)
            }
            set.add(row.seq)
        } else if (row.kind === 'tags') {
            state.tags.add(row.album_id)
        } else if (row.kind === 'meta') {
            state.meta.add(row.album_id)
        }
    }
    flushOutboxState(state)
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
    let indexId = ''
    try {
        indexId = readAlbumIndexJson(dataDir).id
    } catch {
        indexId = albumId
    }
    if (indexId !== albumId) {
        return 0
    }
    const countRow = db.prepare('SELECT COUNT(*) AS count FROM files').get() as
        { count: number } | undefined
    if (Number(countRow?.count ?? 0) === 0) {
        return 0
    }
    /** 分页大小：单批事务保持短小，同时避免把整册资产一次读入内存。 */
    const pageSize = 1000
    /** 按 seq 游标分页读取索引库资产（主键有序，无需 OFFSET 扫描）。 */
    const readAssetPage = (afterSeq: number): AssetRow[] =>
        (
            db
                .prepare(
                    `SELECT f.file_id AS seq, '' AS seq_hex, 'album-index' AS origin_device,
                        '' AS global_id, f.storage_key, f.filename, '' AS ext, f.mime, f.kind,
                        f.size, COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
                        e.duration_ms, e.sha256, e.phash, e.taken_at, f.added_at, f.deleted_at,
                        f.favorite, COALESCE(e.meta_json, '{}') AS meta_json
                 FROM files f LEFT JOIN file_exts e ON e.file_id = f.file_id
                 WHERE f.file_id > ? ORDER BY f.file_id ASC LIMIT ?`,
                )
                .all(afterSeq, pageSize) as unknown as AssetRow[]
        ).map((row) => ({
            ...row,
            seq_hex: formatSeq(row.seq),
            origin_device: '00000000',
            global_id: createAssetId('00000000', albumId, row.seq),
        }))

    // 第一遍：分块校验 global_id 冲突；先校验再写入，避免写到一半失败留下半恢复状态。
    let cursor = Number.MIN_SAFE_INTEGER
    for (;;) {
        const page = readAssetPage(cursor)
        if (page.length === 0) {
            break
        }
        cursor = page[page.length - 1]!.seq
        const batchByGlobal = new Map(page.map((row) => [row.global_id, row]))
        const seen = new Set<string>()
        for (const row of page) {
            if (seen.has(row.global_id)) {
                throw new AppError('CONFLICT', `相册包内资产 global_id 重复：${row.global_id}`)
            }
            seen.add(row.global_id)
        }
        // 批量查询已有占用行：避免逐行 SELECT 的 N+1 与长事务。
        const conflicts = queryInChunks(
            page.map((row) => row.global_id),
            (placeholders, batch) =>
                database
                    .prepare(
                        `SELECT album_id, seq, global_id FROM assets WHERE global_id IN (${placeholders})`,
                    )
                    .all(...batch) as { album_id: string; seq: number; global_id: string }[],
        ).flat()
        for (const conflict of conflicts) {
            const current = batchByGlobal.get(conflict.global_id)
            if (conflict.album_id === albumId && current && conflict.seq === current.seq) {
                continue
            }
            // global_id 全库唯一：被别的 (album, seq) 占用时显式报错，绝不静默顶掉对方（ENG-17）。
            throw new AppError(
                'CONFLICT',
                `相册包资产 global_id 冲突：${conflict.global_id} 已被相册 ${conflict.album_id} 的 #${String(conflict.seq)} 占用`,
            )
        }
    }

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
    // 第二遍：分批事务写入资产，单次事务最多 pageSize 行。
    let imported = 0
    cursor = Number.MIN_SAFE_INTEGER
    for (;;) {
        const page = readAssetPage(cursor)
        if (page.length === 0) {
            break
        }
        cursor = page[page.length - 1]!.seq
        database.transaction((): void => {
            for (const row of page) {
                insertAsset.run(
                    albumId,
                    row.seq,
                    formatSeq(row.seq),
                    '00000000',
                    createAssetId('00000000', albumId, row.seq),
                    row.storage_key,
                    row.filename,
                    (row.filename.split('.').pop() ?? '').toLowerCase(),
                    row.mime,
                    row.kind,
                    row.size,
                    row.width,
                    row.height,
                    row.duration_ms,
                    row.sha256,
                    row.phash,
                    row.taken_at === null ? null : toUnixSeconds(row.taken_at),
                    toUnixSeconds(row.added_at),
                    row.deleted_at === null ? null : toUnixSeconds(row.deleted_at),
                    row.favorite,
                    row.meta_json,
                )
            }
        })
        imported += page.length
    }
    const tags = db
        .prepare(
            `SELECT tag_id, name, name_key, display_name, display_names, color, asset_count,
                created_at, updated_at FROM tags`,
        )
        .all() as unknown as {
        tag_id: number
        name: string
        name_key: string
        display_name: string
        display_names: string
        color: string | null
        asset_count: number
        created_at: number
        updated_at: number
    }[]
    const tagAppId = (tagId: number): string => `index-${String(tagId)}`
    if (tags.length > 0) {
        const insertTag = database.prepare(
            `INSERT OR REPLACE INTO tags (album_id, id, name, name_key, display_name,
                display_names, origin, color, asset_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        database.transaction((): void => {
            for (const tag of tags) {
                insertTag.run(
                    albumId,
                    tagAppId(tag.tag_id),
                    tag.name,
                    tag.name_key,
                    tag.display_name,
                    tag.display_names,
                    'local',
                    tag.color,
                    tag.asset_count,
                    toUnixSeconds(tag.created_at),
                    toUnixSeconds(tag.updated_at),
                )
            }
        })
    }
    // 资产-标签关联按复合主键游标分页，避免百万级关联一次性读入内存。
    const insertLink = database.prepare(
        'INSERT OR REPLACE INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, ?)',
    )
    let lastLinkSeq = Number.MIN_SAFE_INTEGER
    let lastLinkTagId = 0
    for (;;) {
        const links = db
            .prepare(
                `SELECT file_id, tag_id, created_at FROM file_tags
                 WHERE file_id > ? OR (file_id = ? AND tag_id > ?)
                 ORDER BY file_id ASC, tag_id ASC LIMIT ?`,
            )
            .all(lastLinkSeq, lastLinkSeq, lastLinkTagId, pageSize) as {
            file_id: number
            tag_id: number
            created_at: number
        }[]
        if (links.length === 0) {
            break
        }
        const last = links[links.length - 1]!
        lastLinkSeq = last.file_id
        lastLinkTagId = last.tag_id
        database.transaction((): void => {
            for (const link of links) {
                insertLink.run(
                    albumId,
                    link.file_id,
                    tagAppId(link.tag_id),
                    toUnixSeconds(link.created_at),
                )
            }
        })
    }
    return imported
}
