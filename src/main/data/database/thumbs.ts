import { basename, dirname, join } from 'node:path'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { THUMBS_CACHE_SCHEMA_VERSION, thumbCacheSizes, thumbsCacheSchemaSql } from './cache-schema'
import { openSqliteDatabase, type SqliteDatabase } from './sqlite'

/** 缩略图缓存库文件名（位于引擎数据根）。 */
export const THUMBS_CACHE_DB_NAME = 'thumbs.cache.db'

/** 缩略图编码版本；切换编码格式时递增并清理旧缓存。 */
const THUMB_FORMAT_VERSION = 'webp75'

/** 缩略图尺寸架构版本；档位集合变化时清理旧索引与 pack。 */
const THUMB_TIER_VERSION = '540x1200'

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
    const currentTiers = database
        .prepare("SELECT value FROM meta WHERE key = 'thumb_tiers'")
        .get() as { value: string } | undefined
    const formatChanged = current?.value !== THUMB_FORMAT_VERSION
    const tiersChanged = currentTiers?.value !== THUMB_TIER_VERSION
    if (formatChanged) {
        database.prepare('DELETE FROM thumbs').run()
        removeThumbPacks(dataRoot, () => true)
        database
            .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('thumb_format', ?)")
            .run(THUMB_FORMAT_VERSION)
    }
    if (tiersChanged) {
        // 档位变更只清理已不在当前档位集合中的旧索引与 pack，保留仍然有效的当前档位缓存，
        // 避免只是切换/升级档位版本时把已经生成的新档缩略图一并清空重算。
        const allowed = new Set<number>(thumbCacheSizes)
        const placeholders = thumbCacheSizes.map(() => '?').join(', ')
        database
            .prepare(`DELETE FROM thumbs WHERE size NOT IN (${placeholders})`)
            .run(...thumbCacheSizes)
        removeThumbPacks(dataRoot, (size) => !allowed.has(size))
        database
            .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('thumb_tiers', ?)")
            .run(THUMB_TIER_VERSION)
    }
    connections.set(path, database)
    return database
}

/**
 * 按档位过滤删除缩略图 pack 分片文件。
 *
 * @param dataRoot 引擎数据根
 * @param shouldRemove 根据档位字节数判断是否删除
 * @returns 无
 */
function removeThumbPacks(dataRoot: string, shouldRemove: (size: number) => boolean): void {
    const packs = join(dataRoot, 'cache', 'thumbs')
    if (!existsSync(packs)) {
        return
    }
    for (const name of readdirSync(packs)) {
        const matched = /^(\d+)px\.\d+\.pack$/.exec(name)
        if (!matched) {
            continue
        }
        if (!shouldRemove(Number(matched[1]))) {
            continue
        }
        try {
            rmSync(join(packs, name), { force: true })
        } catch {
            // 被占用时留待下次启动清理。
        }
    }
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
