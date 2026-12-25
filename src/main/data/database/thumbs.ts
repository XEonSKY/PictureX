import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { AppDatabase } from './app-db'
import { THUMB_PACKS_RELATIVE_DIR } from '../util/data-layout'

/** 全局缩略图库文件名。 */
const THUMBS_DB_NAME = 'thumbs.db'

/** 已附加全局缩略图库的应用库连接。 */
const attached = new WeakSet<AppDatabase>()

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
function thumbsDbPath(cacheRootOrDataDir: string): string {
    const dataDir =
        basename(cacheRootOrDataDir) === 'cache' ? dirname(cacheRootOrDataDir) : cacheRootOrDataDir
    return join(dataDir, THUMBS_DB_NAME)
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
    const packs = join(dataDir, THUMB_PACKS_RELATIVE_DIR)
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
        const timeMarker = bootstrap
            .prepare("SELECT value FROM meta WHERE key = 'time_unit_seconds'")
            .get() as { value: string } | undefined
        if (timeMarker?.value !== '1') {
            bootstrap.exec('BEGIN IMMEDIATE')
            try {
                bootstrap.exec(
                    `UPDATE thumb_index SET last_access = CAST(last_access / 1000 AS INTEGER)
                     WHERE last_access > 100000000000`,
                )
                bootstrap.exec(
                    `UPDATE thumb_index SET updated_at = CAST(updated_at / 1000 AS INTEGER)
                     WHERE updated_at > 100000000000`,
                )
                bootstrap
                    .prepare(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES ('time_unit_seconds', '1')",
                    )
                    .run()
                bootstrap.exec('COMMIT')
            } catch (error) {
                bootstrap.exec('ROLLBACK')
                throw error
            }
        }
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
