import { existsSync, watch } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parsePixivFilename } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { openSqliteDatabase } from '../database/sqlite'
import { pixivDatabaseSchemaSql, pixivDatabaseSchemaVersion } from '../database/pixiv-schema'
import { openAlbumStore } from './album-store'
import { isLooseAlbum } from './loose'
import { listAlbumRecords } from './registry'
import {
    linkFolder,
    readIgnoredLinkedKeys,
    syncAlbumPaths,
    unlinkMissingAssetsAsync,
} from './linked'
import { withAlbumRecordWriteLock } from '../locks'
import { invalidateMediaUrlCacheForAsset } from '../../asset-rows'
import {
    defaultOfflineRetryBaseMs,
    defaultOfflineRetryMaxMs,
    isDeviceUnavailableFailure,
    offlineRetryDelayMs,
} from '../io/device-errors'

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
    /** 导入/分析等前台任务占用磁盘时返回 true，本轮让路并在稍后重试。 */
    readonly isBusy?: () => boolean
    /** 事件去抖毫秒；默认 1200，测试可缩短。 */
    readonly debounceMs?: number
    /** 可注入目录监听工厂，测试用。 */
    readonly watchDirectory?: (
        root: string,
        listener: (eventType: string, filename: string | Buffer | null) => void,
    ) => AlbumDirectoryWatcher
    /** 设备不可用（可移动盘/网络盘离线）的首次退避毫秒；默认取 defaultOfflineRetryBaseMs，测试可缩短。 */
    readonly offlineRetryBaseMs?: number
    /** 设备不可用退避上限毫秒；默认 5 分钟。 */
    readonly offlineRetryMaxMs?: number
}

/** 目录监听器最小接口。 */
export interface AlbumDirectoryWatcher {
    /** 关闭监听 */
    close: () => void
    /** 订阅错误 */
    on: (event: 'error', listener: () => void) => unknown
}

/** 去抖延迟：文件系统短时间连续事件合并为一次扫描。 */
const watchDebounceMs = 1_200

/** 低频轮询兜底：只补监听器遗漏与新增/删除的相册，不再 15 秒全量 reconcile。 */
const pollIntervalMs = 30 * 60_000

/** 因导入/分析忙而让路后的重试延迟。 */
const busyRetryDelayMs = 30_000

/**
 * 判断监听事件是否来自应用自身写入的数据目录/临时文件。
 *
 * @param filename 文件监听器回调的文件名
 * @returns 应忽略时为 true
 */
export function isSelfWrittenPath(filename: string | Buffer | null): boolean {
    if (filename === null) {
        return false
    }
    const normalized = String(filename).replaceAll('\\', '/')
    const segments = normalized.split('/')
    if (segments.includes('.px')) {
        return true
    }
    const name = segments.at(-1) ?? ''
    return name.startsWith('.px-import-') || name.endsWith('.tmp')
}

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
    storageKeys?: readonly string[],
): number {
    try {
        let rows: { storage_key: string }[]
        if (storageKeys === undefined) {
            rows = openAlbumStore(database, albumId)
                .prepare(
                    'SELECT storage_key FROM album_files WHERE album_id = ? AND deleted_at IS NULL',
                )
                .all(albumId) as { storage_key: string }[]
        } else {
            rows = storageKeys.map((storage_key) => ({ storage_key }))
        }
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
            pixivDb.transaction(() => {
                const insert = pixivDb.prepare(
                    'INSERT OR IGNORE INTO pixiv_sync_queue (illust_id, requested_at) VALUES (?, ?)',
                )
                for (const id of chunk) {
                    if (!known.has(id)) {
                        inserted += Number(insert.run(id, now).changes)
                    }
                }
            })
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

/** 自动监听单册扫描门的可测试状态机。 */
export interface AutoWatchScanGate {
    /**
     * 尝试开始一次扫描；扫描中重复请求只置待重扫标记。
     *
     * @param albumId 相册 ID
     * @returns 本次是否取得扫描权
     */
    tryStart: (albumId: number) => boolean
    /**
     * 结束扫描；若期间有再次触发，返回 true 以便立即再扫一次。
     *
     * @param albumId 相册 ID
     * @returns 是否需要立即重扫
     */
    finish: (albumId: number) => boolean
    /**
     * 判断相册是否正在扫描。
     *
     * @param albumId 相册 ID
     * @returns 是否扫描中
     */
    isScanning: (albumId: number) => boolean
}

/**
 * 创建自动监听扫描门：扫描期间到达的事件合并为一个 pendingRescan 标记。
 *
 * @returns 扫描门状态机
 */
export function createAutoWatchScanGate(): AutoWatchScanGate {
    const scanning = new Set<number>()
    const pending = new Set<number>()
    return {
        tryStart: (albumId) => {
            if (scanning.has(albumId)) {
                pending.add(albumId)
                return false
            }
            scanning.add(albumId)
            pending.delete(albumId)
            return true
        },
        finish: (albumId) => {
            scanning.delete(albumId)
            return pending.delete(albumId)
        },
        isScanning: (albumId) => scanning.has(albumId),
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
    const pixivDb = openSqliteDatabase(pixivPath, {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
    })
    const watchers = new Map<number, AlbumDirectoryWatcher>()
    const timers = new Map<number, ReturnType<typeof setTimeout>>()
    const scanGate = createAutoWatchScanGate()
    /** 扫描期间监听事件携带的增量路径；合并去重，扫描结束后处理。 */
    const pendingPaths = new Map<number, Set<string>>()
    /** 每册连续设备不可用次数：离线/超时时指数退避，恢复后清零。 */
    const offlineFailures = new Map<number, number>()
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

    async function scanAlbum(albumId: number): Promise<void> {
        if (disposed) {
            return
        }
        if (!scanGate.tryStart(albumId)) {
            return
        }
        if (options.isBusy?.() === true) {
            scanGate.finish(albumId)
            schedule(albumId, busyRetryDelayMs)
            return
        }
        const changedPaths = [...(pendingPaths.get(albumId) ?? [])]
        pendingPaths.delete(albumId)
        try {
            const record = listAlbumRecords(database).find((album) => album.album_id === albumId)
            if (!record || (record.type !== 'normal' && record.type !== 'link')) {
                return
            }
            if (isLooseAlbum(record.type, record.path) || record.path.trim() === '') {
                return
            }
            if (!existsSync(record.path)) {
                // 可移动盘/网络盘离线时目录不可见：不丢弃相册，按退避重试，插回后自动补扫。
                scheduleOfflineRetry(albumId)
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
                        const ignoredStorageKeys =
                            record.type === 'link'
                                ? readIgnoredLinkedKeys(database, albumId)
                                : undefined
                        if (changedPaths.length > 0) {
                            const incremental = await syncAlbumPaths({
                                database,
                                albumId,
                                root: record.path,
                                relativePaths: changedPaths,
                                computeSha256: record.type === 'normal',
                                ignoredStorageKeys,
                            })
                            linked = {
                                added: incremental.added,
                                skipped: incremental.skipped,
                                modified: incremental.modified,
                            }
                            removed = { removed: incremental.removed, skipped: false }
                            addedQueue = enqueueMissingPixivWorks(
                                database,
                                pixivDb,
                                albumId,
                                logger,
                                incremental.changedStorageKeys,
                            )
                        } else {
                            linked = await linkFolder({
                                database,
                                albumId,
                                root: record.path,
                                computeSha256: record.type === 'normal',
                                ignoredStorageKeys,
                            })
                            removed = await unlinkMissingAssetsAsync(database, albumId, record.path)
                            addedQueue = enqueueMissingPixivWorks(
                                database,
                                pixivDb,
                                albumId,
                                logger,
                            )
                        }
                    },
                    { timeoutMs: 150 },
                )
            } catch (error) {
                // 导入/编辑/回收站正持有相册写锁时跳过本轮自动同步，下一轮事件或轮询重试。
                if (error instanceof Error && error.message.includes('获取相册写入锁超时')) {
                    if (changedPaths.length > 0) {
                        rememberPendingPaths(albumId, changedPaths)
                    }
                    schedule(albumId, busyRetryDelayMs)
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
                    invalidateMediaUrlCacheForAsset(albumId)
                }
                options.onChanged?.(albumId, {
                    added: linked.added,
                    modified: linked.modified,
                    removed: removed.removed,
                })
            }
            if (offlineFailures.has(albumId)) {
                offlineFailures.delete(albumId)
                logger.info('Album auto-sync recovered', { albumId })
                // 恢复后补装监听器（离线期间根目录不可见，reconcile 跳过了该册）。
                reconcile()
            }
        } catch (error) {
            if (isDeviceUnavailableFailure(error)) {
                if ((offlineFailures.get(albumId) ?? 0) === 0) {
                    // 离线只记一次，避免设备拔出期间每个退避周期都刷日志。
                    logger.warn('Album auto-sync device unavailable; backing off', {
                        albumId,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
                if (changedPaths.length > 0) {
                    rememberPendingPaths(albumId, changedPaths)
                }
                scheduleOfflineRetry(albumId)
                return
            }
            logger.warn('Album auto-sync failed', {
                albumId,
                error: error instanceof Error ? error.message : String(error),
            })
        } finally {
            if (scanGate.finish(albumId)) {
                schedule(albumId, 0)
            }
        }
    }

    /**
     * 记录监听事件路径；路径集合每次扫描消费后清空，重复事件自然合并。
     *
     * @param albumId 相册 ID
     * @param filename 事件相对路径
     * @returns 无
     */
    function rememberFilePath(albumId: number, filename: string): void {
        let paths = pendingPaths.get(albumId)
        if (!paths) {
            paths = new Set<string>()
            pendingPaths.set(albumId, paths)
        }
        paths.add(filename)
    }

    /**
     * 批量恢复待处理路径，用于写锁让路后的重试。
     *
     * @param albumId 相册 ID
     * @param paths 路径列表
     * @returns 无
     */
    function rememberPendingPaths(albumId: number, paths: readonly string[]): void {
        for (const path of paths) {
            rememberFilePath(albumId, path)
        }
    }

    /**
     * 设备不可用（离线/超时/目录缺失）时按指数退避重试；恢复后由成功扫描清零。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    function scheduleOfflineRetry(albumId: number): void {
        const failures = (offlineFailures.get(albumId) ?? 0) + 1
        offlineFailures.set(albumId, failures)
        schedule(
            albumId,
            offlineRetryDelayMs(
                failures,
                options.offlineRetryBaseMs ?? defaultOfflineRetryBaseMs,
                options.offlineRetryMaxMs ?? defaultOfflineRetryMaxMs,
            ),
        )
    }

    function schedule(albumId: number, delay = options.debounceMs ?? watchDebounceMs): void {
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
                // 相册根目录暂不可见（移动盘拔出/网络盘离线）：保持低频探测，恢复后自动补扫。
                scheduleOfflineRetry(album.album_id)
                continue
            }
            active.add(album.album_id)
            if (!watchers.has(album.album_id)) {
                try {
                    const registerListener = (
                        _event: string,
                        filename: string | Buffer | null,
                    ): void => {
                        if (!isSelfWrittenPath(filename)) {
                            if (filename !== null) {
                                rememberFilePath(album.album_id, String(filename))
                            }
                            schedule(album.album_id)
                        }
                    }
                    const watcher = options.watchDirectory
                        ? options.watchDirectory(root, registerListener)
                        : watch(root, { recursive: true }, registerListener)
                    watcher.on('error', () => {
                        watcher.close()
                        watchers.delete(album.album_id)
                    })
                    watchers.set(album.album_id, watcher)
                } catch {
                    // 递归监听不可用时由轮询兜底。
                }
                scheduleEnqueue(album.album_id)
                // 索引库版本不兼容时会按当前结构重建为空库；监听器不会收到历史文件的
                // 变更事件，空索引必须主动排一次全量扫描，才能从磁盘恢复资产列表。
                try {
                    const store = openAlbumStore(database, album.album_id)
                    const row = store
                        .prepare('SELECT COUNT(*) AS count FROM album_files WHERE album_id = ?')
                        .get(album.album_id) as { count?: number } | undefined
                    if (Number(row?.count ?? 0) === 0) {
                        schedule(album.album_id)
                    }
                } catch (error) {
                    logger.warn('Album empty-index check failed', {
                        albumId: album.album_id,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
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
    const poll = setInterval(() => {
        reconcile()
    }, pollIntervalMs)
    poll.unref?.()

    return () => {
        disposed = true
        clearInterval(poll)
        for (const timer of timers.values()) {
            clearTimeout(timer)
        }
        timers.clear()
        pendingPaths.clear()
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
