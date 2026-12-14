import { AppError } from '@picturex/contracts'
import type { AppDatabase } from '../database'

/** 相册锁行。 */
export interface AlbumLock {
    /** 相册 ID */
    readonly albumId: string
    /** 关联任务 ID */
    readonly taskId: string | null
    /** 锁类型，如 import、compaction */
    readonly kind: string
    /** 进程 ID */
    readonly pid: number | null
    /** 获取时间 */
    readonly acquiredAt: number
}

/** 获取锁参数。 */
export interface AcquireLockInput {
    /** 关联任务 ID */
    readonly taskId?: string | null
    /** 锁类型 */
    readonly kind: string
    /** 进程 ID */
    readonly pid?: number | null
    /** 锁超时毫秒，默认 30 分钟 */
    readonly ttlMs?: number
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 锁心跳参数。 */
export interface LockHeartbeatOptions {
    /** 心跳间隔毫秒，必须小于锁超时；默认 30 秒 */
    readonly intervalMs?: number
    /** 锁超时毫秒，默认 30 分钟 */
    readonly ttlMs?: number
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 默认锁超时：30 分钟。 */
const DEFAULT_LOCK_TTL_MS = 30 * 60_000

/** 默认心跳间隔：与相册文件锁一致。 */
const DEFAULT_LOCK_HEARTBEAT_MS = 30_000

/** 清理参数。 */
export interface CleanupLocksOptions {
    /** 锁超时毫秒，默认 30 分钟 */
    readonly ttlMs?: number
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 数据库原始锁行。 */
interface RawLockRow {
    album_id: string
    task_id: string | null
    kind: string
    pid: number | null
    acquired_at: number
}

/**
 * 映射锁行。
 *
 * @param row 原始行
 * @returns 相册锁
 */
function toLock(row: RawLockRow): AlbumLock {
    return {
        albumId: row.album_id,
        taskId: row.task_id,
        kind: row.kind,
        pid: row.pid,
        acquiredAt: row.acquired_at,
    }
}

/**
 * 读取相册当前锁。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 锁；未加锁返回 null
 */
export function readAlbumLock(database: AppDatabase, albumId: string): AlbumLock | null {
    const row = database.prepare('SELECT * FROM album_locks WHERE album_id = ?').get(albumId) as
        RawLockRow | undefined
    return row ? toLock(row) : null
}

/**
 * 列出全部相册锁。
 *
 * @param database 应用数据库
 * @returns 锁列表
 */
export function listAlbumLocks(database: AppDatabase): AlbumLock[] {
    const rows = database
        .prepare('SELECT * FROM album_locks ORDER BY acquired_at ASC')
        .all() as unknown as RawLockRow[]
    return rows.map(toLock)
}

/**
 * 获取相册锁，同一相册同时只允许一个持有者。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param input 获取参数
 * @returns 新的锁
 * @throws {AppError} 锁未过期时抛出 CONFLICT
 */
export function acquireAlbumLock(
    database: AppDatabase,
    albumId: string,
    input: AcquireLockInput,
): AlbumLock {
    const now = input.now ?? Date.now()
    const ttlMs = input.ttlMs ?? DEFAULT_LOCK_TTL_MS
    const existing = readAlbumLock(database, albumId)
    if (existing && existing.acquiredAt + ttlMs > now) {
        if (existing.taskId === (input.taskId ?? null) && existing.kind === input.kind) {
            return existing
        }
        throw new AppError('CONFLICT', '相册已被其他任务锁定')
    }
    database
        .prepare(
            `INSERT INTO album_locks (album_id, task_id, kind, pid, acquired_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (album_id) DO UPDATE SET
                 task_id = excluded.task_id, kind = excluded.kind,
                 pid = excluded.pid, acquired_at = excluded.acquired_at`,
        )
        .run(albumId, input.taskId ?? null, input.kind, input.pid ?? process.pid, now)
    return {
        albumId,
        taskId: input.taskId ?? null,
        kind: input.kind,
        pid: input.pid ?? process.pid,
        acquiredAt: now,
    }
}

/**
 * 刷新相册锁的获取时间，把超时计时重新拨回当前。
 *
 * 长任务（例如整册导入）必须按周期调用，否则超过锁超时后会被判为陈旧锁，
 * 另一个任务可以并行写同一相册。只有仍持锁的任务才能刷新。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param taskId 指定任务 ID 时只刷新该任务的锁
 * @param now 当前时间，默认取系统时间
 * @returns 是否刷新成功（锁不存在或不是该任务的锁时返回 false）
 */
export function heartbeatAlbumLock(
    database: AppDatabase,
    albumId: string,
    taskId?: string,
    now: number = Date.now(),
): boolean {
    const existing = readAlbumLock(database, albumId)
    if (!existing) {
        return false
    }
    if (taskId !== undefined && existing.taskId !== taskId) {
        return false
    }
    const result = database
        .prepare('UPDATE album_locks SET acquired_at = ? WHERE album_id = ?')
        .run(now, albumId) as { changes: number | bigint }
    return Number(result.changes) > 0
}

/**
 * 释放相册锁。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param taskId 指定任务 ID 时只释放该任务的锁
 * @returns 是否释放
 */
export function releaseAlbumLock(database: AppDatabase, albumId: string, taskId?: string): boolean {
    const existing = readAlbumLock(database, albumId)
    if (!existing) {
        return false
    }
    if (taskId !== undefined && existing.taskId !== taskId) {
        return false
    }
    database.prepare('DELETE FROM album_locks WHERE album_id = ?').run(albumId)
    return true
}

/**
 * 清理超时锁。
 *
 * @param database 应用数据库
 * @param options 清理参数
 * @returns 清理数量
 */
export function cleanupStaleLocks(
    database: AppDatabase,
    options: CleanupLocksOptions = {},
): number {
    const now = options.now ?? Date.now()
    const ttlMs = options.ttlMs ?? DEFAULT_LOCK_TTL_MS
    const result = database
        .prepare('DELETE FROM album_locks WHERE acquired_at < ?')
        .run(now - ttlMs) as { changes: number }
    return Number(result.changes)
}

/**
 * 在相册锁保护下执行异步操作，结束时自动释放。
 *
 * 执行期间按心跳周期刷新获取时间：整册导入这类长任务不会因为超过锁超时
 * 被别的任务判成陈旧锁而并行写入。刷新失败（锁被清理或易主）只会停止心跳，
 * 不会中断正在执行的操作。
 *
 * @typeParam T 操作返回值类型
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param input 获取参数
 * @param action 操作体
 * @param options 心跳参数
 * @returns 操作结果
 */
export async function withAlbumLock<T>(
    database: AppDatabase,
    albumId: string,
    input: AcquireLockInput,
    action: () => Promise<T> | T,
    options: LockHeartbeatOptions = {},
): Promise<T> {
    const taskId = input.taskId ?? undefined
    acquireAlbumLock(database, albumId, input)
    // 间隔必须早于超时至少一倍，否则刷新还没发生锁就过期了。
    const intervalMs = Math.max(
        100,
        Math.min(
            options.intervalMs ?? DEFAULT_LOCK_HEARTBEAT_MS,
            (input.ttlMs ?? DEFAULT_LOCK_TTL_MS) / 2,
        ),
    )
    let expired = false
    const timer = setInterval(() => {
        try {
            expired = !heartbeatAlbumLock(database, albumId, taskId, options.now ?? Date.now())
        } catch {
            // 数据库已关闭等异常只停止心跳，交给 finally 释放。
            expired = true
        }
        if (expired) {
            clearInterval(timer)
        }
    }, intervalMs)
    timer.unref()
    try {
        return await action()
    } finally {
        clearInterval(timer)
        releaseAlbumLock(database, albumId, taskId)
    }
}
