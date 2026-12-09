import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pixivCacheDbPath, pixivDataDir } from './paths'

/**
 * Pixiv 缓存数据库。
 *
 * 在线结果缓存与头像/封面索引原先各写一个 JSON 文件；统一放进
 * `plugin-data/pixiv/cache.db` 的 `cache_kv` 表，避免小文件散落与并发写坏。
 * 连接按进程复用，写入同步提交，缓存丢失只影响命中率。
 */

/** 打开连接后在本次操作结束时关闭，避免长期占用缓存数据库文件。 */

/** 缓存表结构。 */
const cacheSchema = `
    CREATE TABLE IF NOT EXISTS cache_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );
`

/**
 * 打开（或复用）Pixiv 缓存数据库。
 *
 * @param engineDataDir 引擎数据目录
 * @returns 数据库连接
 */
export function openPixivCacheDb(engineDataDir: string): DatabaseSync {
    const path = pixivCacheDbPath(engineDataDir)
    mkdirSync(dirname(path), { recursive: true })
    const db = new DatabaseSync(path)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = DELETE')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec(cacheSchema)
    return db
}

/**
 * 读取缓存值。
 *
 * @param engineDataDir 引擎数据目录
 * @param key 缓存键
 * @returns 解析后的值；不存在或损坏时返回 undefined
 */
export function readPixivCacheValue<T>(engineDataDir: string, key: string): T | undefined {
    const db = (() => {
        try {
            return openPixivCacheDb(engineDataDir)
        } catch {
            return null
        }
    })()
    if (db === null) {
        return undefined
    }
    try {
        const row = db.prepare('SELECT value FROM cache_kv WHERE key = ?').get(key) as
            { value: string } | undefined
        return row === undefined ? undefined : (JSON.parse(row.value) as T)
    } catch {
        return undefined
    } finally {
        db.close()
    }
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
    let db: DatabaseSync | null = null
    try {
        db = openPixivCacheDb(engineDataDir)
        db.prepare(
            'INSERT INTO cache_kv (key, value, updated_at) VALUES (?, ?, ?) ' +
                'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(key, JSON.stringify(value), Date.now())
    } catch {
        // 缓存写失败不影响请求结果。
    } finally {
        db?.close()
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
    let db: DatabaseSync | null = null
    try {
        db = openPixivCacheDb(engineDataDir)
        db.prepare('DELETE FROM cache_kv WHERE key = ?').run(key)
    } catch {
        // 删除失败时保留旧值，下次写入会覆盖。
    } finally {
        db?.close()
    }
}

/**
 * 清理旧版本散落的 Pixiv 数据。
 *
 * 旧目录里的图片与 JSON 缓存都能联网重建，升级后直接删除，不做迁移。
 *
 * @param engineDataDir 引擎数据目录
 * @returns 无
 */
export function cleanupLegacyPixivData(engineDataDir: string): void {
    const legacy = [
        'cache/pixiv',
        'cache/pixiv-download',
        'cache/pixiv-page',
        'cache/pixiv-online-cache.json',
        'pixiv.json',
    ]
    for (const relative of legacy) {
        try {
            rmSync(join(engineDataDir, relative), { recursive: true, force: true })
        } catch {
            // 文件被占用时下次启动再清理，不影响本次运行。
        }
    }
    // 图片目录已上移到插件数据目录根：旧的 cache 分区整体作废，按零兼容直接删除。
    for (const relative of ['cache', 'cache.db-wal', 'cache.db-shm']) {
        try {
            rmSync(join(pixivDataDir(engineDataDir), relative), { recursive: true, force: true })
        } catch {
            // 同上，占用时下次启动再清。
        }
    }
}
