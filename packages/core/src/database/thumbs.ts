import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    renameSync,
    rmSync,
    unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { AppDatabase } from './app-db'
import { thumbPackPath, thumbSizes } from '../media/thumbs/paths'

/** 全局缩略图库文件名。 */
const THUMBS_DB_NAME = 'thumbs.db'

/** 已附加全局缩略图库的应用库连接。 */
const attached = new WeakSet<AppDatabase>()

/** 缩略图索引表的完整限定名。 */
export const THUMB_INDEX_TABLE = 'thumbs.thumb_index'

/** 全局缩略图库结构。 */
const thumbSchemaSql = `
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS thumb_index (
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
            CREATE INDEX IF NOT EXISTS thumb_index_album_state
                ON thumb_index (album_id, state);
            CREATE INDEX IF NOT EXISTS thumb_index_lru ON thumb_index (last_access);
`

/**
 * 全局缩略图库路径。
 *
 * 兼容传入旧缓存根（`<dataDir>/cache`）：统一取数据根下的 `thumbs.db`。
 *
 * @param cacheRootOrDataDir 缓存根或数据根
 * @returns 缩略图库绝对路径
 */
export function thumbsDbPath(cacheRootOrDataDir: string): string {
    const dataDir =
        basename(cacheRootOrDataDir) === 'cache' ? dirname(cacheRootOrDataDir) : cacheRootOrDataDir
    return join(dataDir, THUMBS_DB_NAME)
}

/**
 * 把旧 `app.db.thumb_cache` 与旧 pack 文件收进全局缩略图库。
 *
 * pack 只是换目录，内容不变，索引里的 offset/length/crc32 继续有效。
 *
 * @param database 应用数据库
 * @param target 新库连接
 * @param dataDir 数据根
 * @returns 无
 */
function migrateLegacyThumbCache(
    database: AppDatabase,
    target: DatabaseSync,
    dataDir: string,
): void {
    const marker = target
        .prepare("SELECT value FROM meta WHERE key = 'thumb_cache_migrated'")
        .get() as { value: string } | undefined
    if (marker !== undefined) {
        return
    }
    const exists = database
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'thumb_cache'")
        .get()
    if (exists === undefined) {
        target
            .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
            .run('thumb_cache_migrated', '1')
        return
    }
    const rows = database
        .prepare(
            `SELECT album_id, asset_seq, size, pack_id, offset, length, crc32, fingerprint,
                    state, bytes, last_access, updated_at, error
             FROM thumb_cache`,
        )
        .all() as unknown as {
        album_id: string
        asset_seq: number
        size: number
        pack_id: string | null
        offset: number | null
        length: number | null
        crc32: number | null
        fingerprint: string | null
        state: string
        bytes: number
        last_access: number
        updated_at: number
        error: string | null
    }[]
    const insert = target.prepare(
        `INSERT OR IGNORE INTO thumb_index (album_id, asset_seq, size, pack_id, offset, length,
            crc32, fingerprint, state, bytes, last_access, updated_at, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    target.exec('BEGIN IMMEDIATE')
    try {
        for (const row of rows) {
            insert.run(
                row.album_id,
                row.asset_seq,
                row.size,
                row.pack_id,
                row.offset,
                row.length,
                row.crc32,
                row.fingerprint,
                row.state,
                row.bytes,
                row.last_access,
                row.updated_at,
                row.error,
            )
        }
        // 先搬 pack，再写迁移标记：标记一旦落库，索引就会指向新路径，
        // 搬包失败时回滚整个事务，下次启动重试，不会留下指向空文件的索引。
        for (const size of thumbSizes) {
            const source = join(dataDir, 'cache', 'thumbs', `pack-${String(size)}.pack`)
            if (!existsSync(source)) {
                continue
            }
            const destination = thumbPackPath(dataDir, size)
            mkdirSync(dirname(destination), { recursive: true })
            if (existsSync(destination)) {
                unlinkSync(destination)
            }
            renameSync(source, destination)
        }
        target
            .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
            .run('thumb_cache_migrated', '1')
        target.exec('COMMIT')
    } catch (error) {
        target.exec('ROLLBACK')
        throw error
    }
    // 旧表保留但不再读写：删除它会改变基线结构指纹，留在库里只是空壳。
    database.prepare('DELETE FROM thumb_cache').run()
}

/** 缩略图编码版本键。 */
const THUMB_FORMAT_KEY = 'thumb_format'

/** 当前缩略图编码版本；切换编码格式时递增。 */
const THUMB_FORMAT_VERSION = 'webp75'

/**
 * 清理与当前编码版本不一致的缩略图缓存。
 *
 * 缩略图是可重建数据：格式版本变化后旧 pack 里的字节不再是 WebP，
 * 继续复用会以错误 MIME 返回；这里清空索引并删除旧 pack，由预热按需重建。
 *
 * @param bootstrap 缩略图库连接
 * @param dataDir 数据目录
 * @returns 无
 */
function purgeStaleThumbFormat(bootstrap: DatabaseSync, dataDir: string): void {
    const current = bootstrap
        .prepare('SELECT value FROM meta WHERE key = ?')
        .get(THUMB_FORMAT_KEY) as { value: string } | undefined
    if (current?.value === THUMB_FORMAT_VERSION) {
        return
    }
    bootstrap.exec('DELETE FROM thumb_index')
    bootstrap.prepare('DELETE FROM meta WHERE key = ?').run(THUMB_FORMAT_KEY)
    bootstrap
        .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run(THUMB_FORMAT_KEY, THUMB_FORMAT_VERSION)
    const packs = join(dataDir, 'thumbs', 'packs')
    if (!existsSync(packs)) {
        return
    }
    for (const name of readdirSync(packs)) {
        if (!name.endsWith('.pack')) {
            continue
        }
        try {
            rmSync(join(packs, name), { force: true })
        } catch {
            // 被占用的 pack 留到下次启动再删。
        }
    }
}
/**
 * 在应用库连接上附加全局缩略图库，并按需迁移旧索引。
 *
 * 附加后缩略图查询可以直接用 `thumbs.thumb_index` 与应用库资产表做 NOT EXISTS，
 * 不必额外维护第二条连接或跨库查询桥。
 *
 * @param database 应用数据库
 * @returns 无
 */
export function ensureThumbsAttached(database: AppDatabase): void {
    if (attached.has(database)) {
        return
    }
    // 内存库没有落地数据根：用系统临时目录承载缩略图库，避免往工作目录写文件。
    const dataDir =
        database.path === ':memory:'
            ? mkdtempSync(join(tmpdir(), 'picturex-thumbs-'))
            : dirname(database.path)
    const path = thumbsDbPath(dataDir)
    mkdirSync(dataDir, { recursive: true })
    const bootstrap = new DatabaseSync(path)
    try {
        bootstrap.exec('PRAGMA busy_timeout = 5000')
        bootstrap.exec('PRAGMA journal_mode = DELETE')
        bootstrap.exec('PRAGMA synchronous = NORMAL')
        bootstrap.exec(thumbSchemaSql)
        migrateLegacyThumbCache(database, bootstrap, dataDir)
        purgeStaleThumbFormat(bootstrap, dataDir)
    } finally {
        bootstrap.close()
    }
    const escaped = path.replace(/'/g, "''")
    database.handle.exec(`ATTACH DATABASE '${escaped}' AS thumbs`)
    attached.add(database)
}

/**
 * 取得全局缩略图库的预编译语句。
 *
 * SQL 中使用 `thumbs.thumb_index` 作为表名。
 *
 * @param database 应用数据库
 * @param sql SQL 文本
 * @returns 预编译语句
 */
export function thumbsPrepare(database: AppDatabase, sql: string): StatementSync {
    ensureThumbsAttached(database)
    return database.prepare(sql)
}
