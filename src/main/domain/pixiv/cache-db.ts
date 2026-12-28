import { join } from 'node:path'
import { openSqliteDatabase, type SqliteDatabase } from '../../data/database/sqlite'
import { PIXIV_CACHE_SCHEMA_VERSION, pixivCacheSchemaSql } from '../../data/database/cache-schema'
import { nowSeconds } from '../../data/util/time'

/**
 * Pixiv 缓存数据库。
 *
 * 在线结果缓存与头像/封面索引原先各写一个 JSON 文件；统一放进
 * `pixiv/cache.db` 的 `cache_kv` 表，避免小文件散落与并发写坏。
 * 连接按数据目录在进程内复用；写入同步提交，缓存丢失只影响命中率。
 */

/**
 * 按数据根缓存的 `pixiv.cache.db` 连接。
 *
 * 挂到 globalThis 以便测试 `vi.resetModules()` 与 HMR 后仍能拿到同一批连接并显式关闭，
 * 避免旧模块实例持有的连接泄漏文件句柄。
 */
const connectionRegistryKey = Symbol.for('picturex.pixivCacheConnections')
const globalRegistry = globalThis as unknown as Record<
    symbol,
    Map<string, SqliteDatabase> | undefined
>
const connections = globalRegistry[connectionRegistryKey] ?? new Map<string, SqliteDatabase>()
globalRegistry[connectionRegistryKey] = connections

/**
 * 打开（或复用）Pixiv 缓存数据库。
 *
 * @param engineDataDir 引擎数据目录
 * @returns 数据库连接
 */
export function openPixivCacheConnection(engineDataDir: string): SqliteDatabase {
    const path = join(engineDataDir, 'pixiv.cache.db')
    const cached = connections.get(path)
    if (cached) {
        return cached
    }
    const database = openSqliteDatabase(path, {
        schema: pixivCacheSchemaSql,
        schemaVersion: PIXIV_CACHE_SCHEMA_VERSION,
        journalMode: 'wal',
    })
    connections.set(path, database)
    return database
}

/**
 * 关闭全部 Pixiv 缓存库连接。
 *
 * @returns 无
 */
export function closeAllPixivCacheDatabases(): void {
    for (const connection of connections.values()) {
        connection.close()
    }
    connections.clear()
}

/**
 * 写入缓存值。
 *
 * @param engineDataDir 引擎数据目录
 * @param key 缓存键
 * @param value 可序列化的值
 * @returns 无
 */
export function writePixivCacheValue(engineDataDir: string, key: string, value: unknown): void {
    try {
        const db = openPixivCacheConnection(engineDataDir)
        db.prepare(
            'INSERT INTO cache_kv (key, value, updated_at) VALUES (?, ?, ?) ' +
                'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(key, JSON.stringify(value), nowSeconds())
    } catch {
        // 缓存写失败不影响请求结果。
    }
}

/**
 * 删除缓存值。
 *
 * @param engineDataDir 引擎数据目录
 * @param key 缓存键
 * @returns 无
 */
export function deletePixivCacheValue(engineDataDir: string, key: string): void {
    try {
        const db = openPixivCacheConnection(engineDataDir)
        db.prepare('DELETE FROM cache_kv WHERE key = ?').run(key)
    } catch {
        // 删除失败时保留旧值，下次写入会覆盖。
    }
}

/**
 * 按前缀列出缓存键值，用于按条目分 key 存储的缓存加载（PIX-20）。
 *
 * @param engineDataDir 引擎数据目录
 * @param prefix 键前缀
 * @returns 匹配的键值列表
 */
export function listPixivCacheValuesByPrefix(
    engineDataDir: string,
    prefix: string,
): Array<{ key: string; value: unknown }> {
    try {
        const db = openPixivCacheConnection(engineDataDir)
        const escaped = prefix.replace(/[\\%_]/g, '\\$&')
        const rows = db
            .prepare("SELECT key, value FROM cache_kv WHERE key LIKE ? ESCAPE '\\'")
            .all(`${escaped}%`) as Array<{ key: string; value: string }>
        const result: Array<{ key: string; value: unknown }> = []
        for (const row of rows) {
            try {
                result.push({ key: row.key, value: JSON.parse(row.value) as unknown })
            } catch {
                // 损坏条目跳过。
            }
        }
        return result
    } catch {
        return []
    }
}

/**
 * 按前缀删除缓存键，用于清空按条目分 key 存储的缓存（PIX-20）。
 *
 * @param engineDataDir 引擎数据目录
 * @param prefix 键前缀
 * @returns 无
 */
export function deletePixivCacheValuesByPrefix(engineDataDir: string, prefix: string): void {
    try {
        const db = openPixivCacheConnection(engineDataDir)
        const escaped = prefix.replace(/[\\%_]/g, '\\$&')
        db.prepare("DELETE FROM cache_kv WHERE key LIKE ? ESCAPE '\\'").run(`${escaped}%`)
    } catch {
        // 清理失败不影响流程。
    }
}
