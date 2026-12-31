import { setTimeout as delay } from 'node:timers/promises'
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
    writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { writeFile as writeFileAsync } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { nowSeconds, toUnixSeconds } from '../util/time'
import type { AppDatabase } from '../database'
import { getAlbumRecord } from '../album/registry'

/** 默认判定锁陈旧的毫秒阈值。 */
export const DEFAULT_STALE_LOCK_MS = 10 * 60_000

/** 文件锁持有者信息。 */
export interface FileLockOwner {
    /** 持有者进程 ID */
    readonly pid: number
    /** 持有者主机名 */
    readonly hostname: string
    /** 获取时间戳；心跳会刷新 */
    readonly startedAt: number
    /** 单调令牌，用于识别「拿到的仍是自己那一次获取」 */
    readonly token?: string
}

/** 文件锁获取参数。 */
export interface FileLockOptions {
    /** 判定陈旧的毫秒阈值，默认 10 分钟 */
    readonly staleMs?: number
    /** 获取超时毫秒，默认 1000 */
    readonly timeoutMs?: number
    /** 重试间隔毫秒，默认 10 */
    readonly retryMs?: number
    /** 当前时间，便于测试 */
    readonly now?: number
    /** 持有者进程 ID，默认当前进程 */
    readonly pid?: number
    /** 持有者主机名，默认当前主机 */
    readonly hostname?: string
}

/** 文件锁清理参数。 */
export interface CleanupFileLocksOptions {
    /** 判定陈旧的毫秒阈值，默认 10 分钟 */
    readonly staleMs?: number
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 文件锁句柄。 */
export interface FileLockHandle {
    /** 锁文件路径 */
    readonly path: string
    /** 持有者信息 */
    readonly owner: FileLockOwner
    /** 刷新持有时间；长任务定期调用，避免被其它进程判定为陈旧锁 */
    readonly heartbeat: () => void
    /** 异步刷新持有时间：后台定时器使用，不阻塞主线程事件循环 */
    readonly heartbeatAsync: () => Promise<void>
    /** 释放锁；锁已被替换时保留新持有者的文件 */
    readonly release: () => void
}

/** 相册写入锁文件名。 */
const WRITE_LOCK_FILE = 'lock'

/**
 * 计算相册写入锁路径。
 *
 * 锁文件写在相册数据目录内（普通相册为 `<相册根>/.px`，关联相册为 link 目录），
 * 不写入媒体根，避免只读源目录被污染。锁在该相册的导入、回收站、标签、
 * 同步与压缩之间共享，同一时刻只有一个写入者。
 *
 * @param dataDir 相册数据目录
 * @returns 写入锁文件的绝对路径
 */
export function albumWriteLockPath(dataDir: string): string {
    return join(dataDir, WRITE_LOCK_FILE)
}

/**
 * 读取文件锁持有者。
 *
 * @param lockPath 锁文件路径
 * @returns 持有者信息；文件缺失或内容损坏返回 null
 */
export function readFileLockOwner(lockPath: string): FileLockOwner | null {
    if (!existsSync(lockPath)) {
        return null
    }
    try {
        const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<FileLockOwner>
        if (
            typeof raw.pid !== 'number' ||
            !Number.isInteger(raw.pid) ||
            raw.pid <= 0 ||
            typeof raw.hostname !== 'string' ||
            raw.hostname.length === 0 ||
            typeof raw.startedAt !== 'number' ||
            !Number.isFinite(raw.startedAt)
        ) {
            return null
        }
        return {
            pid: raw.pid,
            hostname: raw.hostname,
            startedAt: toUnixSeconds(raw.startedAt),
            ...(typeof raw.token === 'string' && raw.token.length > 0 ? { token: raw.token } : {}),
        }
    } catch {
        return null
    }
}

/**
 * 判断进程是否仍存活。
 *
 * 使用 `process.kill(pid, 0)` 语义探测；无权限说明进程存在，按存活处理。
 *
 * @param pid 进程 ID
 * @returns 是否存活
 */
function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false
    }
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
}

/**
 * 判断锁文件是否陈旧。
 *
 * 损坏或缺失的锁文件按陈旧处理；同主机持有进程不存在、或超过时间阈值时视为陈旧。
 * 异主机且未超时的锁无法探测进程，按活跃处理。
 *
 * @param lockPath 锁文件路径
 * @param options 清理参数
 * @returns 是否陈旧
 */
export function isFileLockStale(lockPath: string, options: CleanupFileLocksOptions = {}): boolean {
    if (!existsSync(lockPath)) {
        return false
    }
    const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS
    const now = options.now ?? Date.now()
    const owner = readFileLockOwner(lockPath)
    if (!owner) {
        return true
    }
    if (owner.hostname === hostname() && !isProcessAlive(owner.pid)) {
        return true
    }
    return toUnixSeconds(now) - owner.startedAt >= Math.floor(staleMs / 1000)
}

/**
 * 判断两份持有者信息是否描述同一把锁。
 *
 * @param left 持有者快照
 * @param right 持有者快照
 * @returns 是否一致
 */
function sameLockOwner(left: FileLockOwner | null, right: FileLockOwner | null): boolean {
    if (left === null || right === null) {
        return left === right
    }
    return (
        left.pid === right.pid &&
        left.hostname === right.hostname &&
        left.startedAt === right.startedAt &&
        left.token === right.token
    )
}

/**
 * 释放文件锁。
 *
 * 只有锁文件仍由当前持有者写入时才删除，避免误删接管者的锁；归属按进程、
 * 主机与单调令牌判定（心跳可能已异步推进 startedAt，不能只看旧时间戳）。
 *
 * @param lockPath 锁文件路径
 * @param owner 持有者信息
 * @returns 是否删除
 */
function releaseFileLock(lockPath: string, owner: FileLockOwner): boolean {
    const current = readFileLockOwner(lockPath)
    if (
        !current ||
        current.pid !== owner.pid ||
        current.hostname !== owner.hostname ||
        current.token !== owner.token
    ) {
        return false
    }
    try {
        unlinkSync(lockPath)
        return true
    } catch {
        return false
    }
}

/**
 * 判断错误是否表示锁文件已存在。
 *
 * @param error 捕获的错误
 * @returns 是否为 EEXIST
 */
function isAlreadyExists(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'EEXIST'
}

/**
 * 获取文件锁；持有者进程不存在或超过阈值时接管陈旧锁。
 *
 * @param lockPath 锁文件路径
 * @param options 获取参数
 * @returns 文件锁句柄
 * @throws {Error} 活跃锁在超时时间内未释放时抛出「获取相册写入锁超时」
 */
export async function acquireFileLock(
    lockPath: string,
    options: FileLockOptions = {},
): Promise<FileLockHandle> {
    const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS
    const timeoutMs = options.timeoutMs ?? 1000
    const retryMs = options.retryMs ?? 10
    const baseNow = options.now ?? Date.now()
    const startedAt = Date.now()
    let currentStartedAt = toUnixSeconds(baseNow)
    const storedStartedAt = toUnixSeconds(baseNow)
    let released = false
    const owner: FileLockOwner = {
        pid: options.pid ?? process.pid,
        hostname: options.hostname ?? hostname(),
        startedAt: storedStartedAt,
        // 单调令牌：同一进程重复获取同一条目时，靠它识别「锁已换庄」。
        token: randomUUID(),
    }
    // 心跳节流：陈旧阈值内的租约无需每 30 秒重写同一把锁，约 1/3 阈值刷新一次即可。
    const refreshIntervalSeconds = Math.max(1, Math.floor(staleMs / 3000))
    /**
     * 计算下一次心跳是否需要写盘以及要写入的内容；仅当锁仍属于本次持有时刷新。
     *
     * @returns 待写入文本；无需刷新或锁已易主时为 null
     */
    const prepareHeartbeat = (): string | null => {
        const current = readFileLockOwner(lockPath)
        if (
            !current ||
            current.pid !== owner.pid ||
            current.hostname !== owner.hostname ||
            current.token !== owner.token
        ) {
            return null
        }
        const currentNow = nowSeconds()
        if (currentNow - current.startedAt < refreshIntervalSeconds) {
            return null
        }
        currentStartedAt = currentNow
        return `${JSON.stringify({ ...owner, startedAt: toUnixSeconds(currentStartedAt) })}\n`
    }
    /**
     * 同步刷新锁的持有时间；仅当锁文件仍属于当前进程时写入。
     *
     * @returns 无
     */
    const heartbeat = (): void => {
        const payload = prepareHeartbeat()
        if (payload === null) {
            return
        }
        try {
            writeFileSync(lockPath, payload)
        } catch {
            // 心跳失败不抛出：下一轮仍会按原持有时间被判定，最坏情况退回 TTL 兜底。
        }
    }
    let heartbeatInFlight = false
    /**
     * 异步刷新锁的持有时间，供后台定时器调用，避免同步写阻塞主线程。
     *
     * @returns 写盘完成时 resolve；失败不抛出
     */
    const heartbeatAsync = async (): Promise<void> => {
        if (released || heartbeatInFlight) {
            return
        }
        const payload = prepareHeartbeat()
        if (payload === null) {
            return
        }
        heartbeatInFlight = true
        try {
            await writeFileAsync(lockPath, payload)
        } catch {
            // 心跳失败不抛出：下一轮仍会按原持有时间被判定，最坏情况退回 TTL 兜底。
        } finally {
            heartbeatInFlight = false
        }
        if (released) {
            // 异步写与释放并发：写完后若锁仍属于本次持有则补删，避免把已释放的锁重新写出来。
            const latest = readFileLockOwner(lockPath)
            if (latest && latest.token === owner.token) {
                try {
                    unlinkSync(lockPath)
                } catch {
                    // 其它进程已清理，无需处理。
                }
            }
        }
    }
    if (!isAbsolute(lockPath)) {
        // 锁必须落在绝对路径下：相对路径会按进程工作目录解析，把锁写到仓库或安装目录里。
        throw new Error(`相册写入锁路径必须是绝对路径：${lockPath}`)
    }
    mkdirSync(dirname(lockPath), { recursive: true })

    for (;;) {
        try {
            const descriptor = openSync(lockPath, 'wx')
            try {
                writeSync(
                    descriptor,
                    `${JSON.stringify({ ...owner, startedAt: toUnixSeconds(owner.startedAt) })}\n`,
                )
            } finally {
                closeSync(descriptor)
            }
            return {
                path: lockPath,
                owner,
                heartbeat,
                heartbeatAsync,
                release: () => {
                    released = true
                    releaseFileLock(lockPath, owner)
                },
            }
        } catch (error) {
            if (!isAlreadyExists(error)) {
                throw error
            }
        }

        const elapsed = Date.now() - startedAt
        const staleSnapshot = readFileLockOwner(lockPath)
        if (isFileLockStale(lockPath, { staleMs, now: baseNow + elapsed })) {
            // 抢占式接管陈旧锁：原子改名到本进程专属路径，只有改名成功者才有权删除；
            // 改名后核对内容仍是刚才判定的那把旧锁，避免删掉其他进程刚创建的新锁（TOCTOU）。
            const claimedPath = `${lockPath}.stale-${randomUUID()}`
            try {
                renameSync(lockPath, claimedPath)
            } catch {
                // 其它进程已经接管/释放，直接进入下一轮重试。
                continue
            }
            const claimedOwner = readFileLockOwner(claimedPath)
            if (sameLockOwner(claimedOwner, staleSnapshot)) {
                try {
                    unlinkSync(claimedPath)
                } catch {
                    // 删除失败时残留 .stale 文件，下一轮按新锁重新竞争。
                }
            } else {
                // 改名窗口内锁已被新的持有者替换：尽力放回原位，放不回说明已有新锁，直接重试。
                try {
                    renameSync(claimedPath, lockPath)
                } catch {
                    try {
                        unlinkSync(claimedPath)
                    } catch {
                        // 忽略清理失败。
                    }
                }
            }
            continue
        }
        if (elapsed >= timeoutMs) {
            throw new Error('获取相册写入锁超时')
        }
        await delay(retryMs)
    }
}

/**
 * 清理相册数据目录下的陈旧写入锁。
 *
 * @param dataDirs 相册数据目录列表
 * @param options 清理参数
 * @returns 清理的锁文件数量
 */
export function cleanupStaleWriteLocks(
    dataDirs: readonly string[],
    options: CleanupFileLocksOptions = {},
): number {
    let cleaned = 0
    for (const root of dataDirs) {
        const lockPath = albumWriteLockPath(root)
        try {
            if (!existsSync(lockPath) || !isFileLockStale(lockPath, options)) {
                continue
            }
            unlinkSync(lockPath)
            cleaned += 1
        } catch {
            // 锁文件无法读取或删除时跳过，交给获取锁时的陈旧接管兜底。
        }
    }
    return cleaned
}

/** 相册写入锁心跳间隔；长任务期间定期刷新，避免被其它设备判定为陈旧。 */
const writeLockHeartbeatMs = 30_000

/**
 * 在相册写入锁内执行一段写操作。
 *
 * 锁覆盖导入、回收站、标签收藏、同步 push 与压缩：同一相册同一时刻只有一个写入者，
 * 因此各库可以安全地关闭 WAL。任务执行期间自动心跳，异常也会释放锁；
 * 进程崩溃留下的锁由后续获取按过期规则接管。
 *
 * @typeParam T 任务返回值类型
 * @param dataDir 相册数据目录
 * @param task 写操作
 * @param options 获取参数
 * @returns 任务返回值
 * @throws {Error} 获取锁超时或任务抛出时透传
 */
export async function withAlbumWriteLock<T>(
    dataDir: string,
    task: () => Promise<T>,
    options: FileLockOptions = {},
): Promise<T> {
    const handle = await acquireFileLock(albumWriteLockPath(dataDir), options)
    // 定时心跳走异步写盘：30s 一次的锁刷新不再同步阻塞主线程事件循环。
    const timer = setInterval(() => {
        void handle.heartbeatAsync()
    }, writeLockHeartbeatMs)
    timer.unref()
    try {
        return await task()
    } finally {
        clearInterval(timer)
        handle.release()
    }
}

/**
 * 按应用库中的相册登记获取对应写入锁。
 *
 * 普通相册继续使用 `<相册根>/.px/lock`，与导入、回收站、编辑共用同一把锁；
 * 关联相册没有 `.px` 数据目录，使用数据根下独立的每册锁目录。
 *
 * @typeParam T 任务返回值类型
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param task 写操作
 * @param options 获取参数
 * @returns 任务返回值
 * @throws {Error} 相册不存在、获取锁超时或任务抛出时透传
 */
export async function withAlbumRecordWriteLock<T>(
    database: AppDatabase,
    albumId: number,
    task: () => Promise<T>,
    options: FileLockOptions = {},
): Promise<T> {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        throw new Error(`相册不存在：${String(albumId)}`)
    }
    return withAlbumWriteLock(albumRecordLockDir(database, record), task, options)
}

/**
 * 计算相册登记对应的写入锁目录。
 *
 * 普通相册为 `<相册根>/.px`，关联相册为数据根下 `album-locks/album-<ID>`；
 * 形态转换需要同时锁住新旧两种目录，避免切换瞬间并发写入落到不同数据库。
 *
 * @param database 应用数据库（决定数据根位置）
 * @param record 相册登记（只用到 ID、类型与路径）
 * @returns 锁目录绝对路径
 */
export function albumRecordLockDir(
    database: AppDatabase,
    record: { readonly album_id: number; readonly type: string; readonly path: string },
): string {
    return record.type === 'normal'
        ? join(record.path, '.px')
        : join(dirname(database.path), 'album-locks', `album-${String(record.album_id)}`)
}
