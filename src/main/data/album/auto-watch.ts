import { existsSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parsePixivFilename } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { openSqliteDatabase } from '../database/sqlite'
import { pixivDatabaseSchemaSql } from '../database/pixiv-schema'
import { openAlbumStore } from './album-store'
import { isLooseAlbum } from './loose'
import { listAlbumRecords } from './registry'
import { linkFolder, readIgnoredLinkedKeys, unlinkMissingAssetsAsync } from './linked'
import { withAlbumRecordWriteLock } from '../locks'
import { invalidateMediaUrlCache } from '../../asset-rows'

/** 自动监听依赖。 */
export interface AlbumAutoWatchOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 日志器 */
    readonly logger: {
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
    }
    /** 相册内容变化后的回调（新增/修改资产时由调用方调度分析） */
    readonly onChanged?: (
        albumId: number,
        changed: { added: number; modified: number; removed: number },
    ) => void
}

/** 去抖延迟：文件系统短时间连续事件合并为一次扫描。 */
const watchDebounceMs = 1_200

/** 轮询兜底：捕获监听器遗漏的事件与新增/删除的相册。 */
const pollIntervalMs = 15_000

/** 插入待同步队列的批次大小。 */
const queueChunkSize = 400

/**
 * 扫描本地相册里的 Pixiv 命名文件，把 pixiv.db 缺失的作品写入待同步队列。
 *
 * @param database 核心应用库
 * @param pixivDb pixiv.db 连接
 * @param albumId 相册 ID
 * @param albums 已知相册列表
 * @returns 新登记数量
 */
function enqueueMissingPixivWorks(
    database: AppDatabase,
    pixivDb: ReturnType<typeof openSqliteDatabase>,
    albumId: number,
    logger: AlbumAutoWatchOptions['logger'],
): number {
    try {
        const store = openAlbumStore(database, albumId)
        const rows = store
            .prepare(
                'SELECT storage_key FROM album_files WHERE album_id = ? AND deleted_at IS NULL',
            )
            .all(albumId) as { storage_key: string }[]
        const ids = new Set<string>()
        for (const row of rows) {
            const parsed = parsePixivFilename(
                basename(String(row.storage_key).replaceAll('\\', '/')),
            )
            if (parsed) {
                ids.add(parsed.illustId)
            }
        }
        if (ids.size === 0) {
            return 0
        }
        let inserted = 0
        const now = Math.floor(Date.now() / 1000)
        const list = [...ids]
        for (let start = 0; start < list.length; start += queueChunkSize) {
            const chunk = list.slice(start, start + queueChunkSize)
            const placeholders = chunk.map(() => '?').join(', ')
            const known = new Set(
                (
                    pixivDb
                        .prepare(
                            `SELECT illust_id FROM pixiv_illusts WHERE illust_id IN (${placeholders})`,
                        )
                        .all(...chunk) as { illust_id: string }[]
                ).map((row) => row.illust_id),
            )
            const insert = pixivDb.prepare(
                'INSERT OR IGNORE INTO pixiv_sync_queue (illust_id, requested_at) VALUES (?, ?)',
            )
            for (const id of chunk) {
                if (!known.has(id)) {
                    inserted += Number(insert.run(id, now).changes)
                }
            }
        }
        return inserted
    } catch (error) {
        logger.warn('Pixiv missing queue scan failed', {
            albumId,
            error: error instanceof Error ? error.message : String(error),
        })
        return 0
    }
}

/**
 * 启动相册目录自动监听：文件新增/修改自动入库、源文件消失时安全清理，并登记缺失的 Pixiv 作品。
 *
 * @param options 监听依赖
 * @returns 停止监听的函数
 */
export function startAlbumAutoWatch(options: AlbumAutoWatchOptions): () => void {
    const { database, logger } = options
    const pixivPath = join(dirname(database.path), 'pixiv.db')
    const pixivDb = openSqliteDatabase(pixivPath, { schema: pixivDatabaseSchemaSql })
    const watchers = new Map<number, FSWatcher>()
    const timers = new Map<number, ReturnType<typeof setTimeout>>()
    const scanning = new Set<number>()
    /** 延迟的 Pixiv 缺失队列扫描定时器：逐个错峰执行，避免启动瞬间全库同步阻塞。 */
    const enqueueTimers = new Set<ReturnType<typeof setTimeout>>()
    let enqueueSequence = 0
    let disposed = false

    /**
     * 错峰调度一次缺失 Pixiv 作品入队扫描。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    const scheduleEnqueue = (albumId: number): void => {
        enqueueSequence += 1
        const delay = 300 + Math.min(20_000, enqueueSequence * 200)
        const timer = setTimeout(() => {
            enqueueTimers.delete(timer)
            if (!disposed) {
                enqueueMissingPixivWorks(database, pixivDb, albumId, logger)
            }
        }, delay)
        timer.unref?.()
        enqueueTimers.add(timer)
    }

    const scanAlbum = async (albumId: number): Promise<void> => {
        if (disposed || scanning.has(albumId)) {
            return
        }
        scanning.add(albumId)
        try {
            const record = listAlbumRecords(database).find((album) => album.album_id === albumId)
            if (!record || (record.type !== 'normal' && record.type !== 'link')) {
                return
            }
            if (isLooseAlbum(record.type, record.path) || record.path.trim() === '') {
                return
            }
            if (!existsSync(record.path)) {
                return
            }
            let linked = { added: 0, skipped: 0, modified: 0 }
            let removed = { removed: 0, skipped: false }
            let addedQueue = 0
            try {
                await withAlbumRecordWriteLock(
                    database,
                    albumId,
                    async () => {
                        linked = await linkFolder({
                            database,
                            albumId,
                            root: record.path,
                            computeSha256: record.type === 'normal',
                            ignoredStorageKeys:
                                record.type === 'link'
                                    ? readIgnoredLinkedKeys(database, albumId)
                                    : undefined,
                        })
                        removed = await unlinkMissingAssetsAsync(database, albumId, record.path)
                        addedQueue = enqueueMissingPixivWorks(database, pixivDb, albumId, logger)
                    },
                    { timeoutMs: 150 },
                )
            } catch (error) {
                // 导入/编辑/回收站正持有相册写锁时跳过本轮自动同步，下一轮事件或轮询重试。
                if (error instanceof Error && error.message.includes('获取相册写入锁超时')) {
                    return
                }
                throw error
            }
            const changed = linked.added > 0 || linked.modified > 0 || removed.removed > 0
            if (changed || addedQueue > 0) {
                logger.info('Album auto-synced', {
                    albumId,
                    added: linked.added,
                    modified: linked.modified,
                    removed: removed.removed,
                    pixivQueued: addedQueue,
                })
            }
            if (changed) {
                if (linked.modified > 0) {
                    invalidateMediaUrlCache()
                }
                options.onChanged?.(albumId, {
                    added: linked.added,
                    modified: linked.modified,
                    removed: removed.removed,
                })
            }
        } catch (error) {
            logger.warn('Album auto-sync failed', {
                albumId,
                error: error instanceof Error ? error.message : String(error),
            })
        } finally {
            scanning.delete(albumId)
        }
    }

    const schedule = (albumId: number, delay = watchDebounceMs): void => {
        if (disposed) {
            return
        }
        const existing = timers.get(albumId)
        if (existing !== undefined) {
            clearTimeout(existing)
        }
        timers.set(
            albumId,
            setTimeout(() => {
                timers.delete(albumId)
                void scanAlbum(albumId)
            }, delay),
        )
    }

    const reconcile = (): void => {
        if (disposed) {
            return
        }
        const albums = listAlbumRecords(database)
        const active = new Set<number>()
        for (const album of albums) {
            if (album.path.trim() === '' || isLooseAlbum(album.type, album.path)) {
                continue
            }
            const root = resolve(album.path)
            if (!existsSync(root)) {
                continue
            }
            active.add(album.album_id)
            if (!watchers.has(album.album_id)) {
                try {
                    const watcher = watch(root, { recursive: true }, () => schedule(album.album_id))
                    watcher.on('error', () => {
                        watcher.close()
                        watchers.delete(album.album_id)
                    })
                    watchers.set(album.album_id, watcher)
                } catch {
                    // 递归监听不可用时由轮询兜底。
                }
                scheduleEnqueue(album.album_id)
            }
        }
        for (const [albumId, watcher] of watchers) {
            if (!active.has(albumId)) {
                watcher.close()
                watchers.delete(albumId)
            }
        }
    }

    reconcile()
    let lastFullScan = Date.now()
    const poll = setInterval(() => {
        reconcile()
        if (Date.now() - lastFullScan >= 300_000) {
            lastFullScan = Date.now()
            for (const albumId of watchers.keys()) {
                schedule(albumId, 300)
            }
        }
    }, pollIntervalMs)
    poll.unref?.()

    return () => {
        disposed = true
        clearInterval(poll)
        for (const timer of timers.values()) {
            clearTimeout(timer)
        }
        timers.clear()
        for (const watcher of watchers.values()) {
            watcher.close()
        }
        watchers.clear()
        for (const timer of enqueueTimers) {
            clearTimeout(timer)
        }
        enqueueTimers.clear()
        try {
            pixivDb.close()
        } catch {
            // 关闭冲突时忽略。
        }
    }
}
