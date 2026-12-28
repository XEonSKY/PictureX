import { basename, dirname, join } from 'node:path'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { THUMBS_CACHE_SCHEMA_VERSION, thumbsCacheSchemaSql } from './cache-schema'
import { openSqliteDatabase, type SqliteDatabase } from './sqlite'

/** 缩略图缓存库文件名（位于引擎数据根）。 */
export const THUMBS_CACHE_DB_NAME = 'thumbs.cache.db'

/** 缩略图编码版本；切换编码格式时递增并清理旧缓存。 */
const THUMB_FORMAT_VERSION = 'webp75'

/** 按数据根缓存的缩略图库连接。 */
const connections = new Map<string, SqliteDatabase>()

/**
 * 由缓存根（`<dataDir>/cache`）推导引擎数据根。
 *
 * @param cacheRoot 缓存根或数据根
 * @returns 数据根绝对路径
 */
export function thumbDataRootOf(cacheRoot: string): string {
    return basename(cacheRoot) === 'cache' ? dirname(cacheRoot) : cacheRoot
}

/**
 * 打开（或复用）`thumbs.cache.db`。
 *
 * @param cacheRoot 缓存根（`<dataDir>/cache`）或数据根
 * @returns 缩略图缓存库连接
 */
export function openThumbsCacheDatabase(cacheRoot: string): SqliteDatabase {
    const dataRoot = thumbDataRootOf(cacheRoot)
    const path = join(dataRoot, THUMBS_CACHE_DB_NAME)
    const cached = connections.get(path)
    if (cached) {
        return cached
    }
    const database = openSqliteDatabase(path, {
        schema: thumbsCacheSchemaSql,
        schemaVersion: THUMBS_CACHE_SCHEMA_VERSION,
        journalMode: 'wal',
    })
    // 编码格式版本与表结构版本相互独立：即使 schema 未变，只升级 THUMB_FORMAT_VERSION
    // 也必须清掉旧格式行与 pack。
    const current = database.prepare("SELECT value FROM meta WHERE key = 'thumb_format'").get() as
        { value: string } | undefined
    if (current?.value !== THUMB_FORMAT_VERSION) {
        database.prepare('DELETE FROM thumbs').run()
        database
            .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('thumb_format', ?)")
            .run(THUMB_FORMAT_VERSION)
        const packs = join(dataRoot, 'cache', 'thumbs')
        if (existsSync(packs)) {
            for (const name of readdirSync(packs)) {
                if (/^\d+px\.\d+\.pack$/.test(name)) {
                    try {
                        rmSync(join(packs, name), { force: true })
                    } catch {
                        // 被占用时留待下次启动清理。
                    }
                }
            }
        }
    }
    connections.set(path, database)
    return database
}

/**
 * 关闭全部缩略图库连接。
 *
 * @returns 无
 */
export function closeAllThumbsDatabases(): void {
    for (const database of connections.values()) {
        database.close()
    }
    connections.clear()
}
