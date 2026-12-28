/**
 * 只读文件句柄池：按路径缓存已打开的 FileHandle，供 pack 通过带 position 的 pread 复用。
 *
 * 读路径不再为每张缩略图 open/close；替换、压缩、删除前先调用 invalidateFdPool 关闭句柄。
 */
import { open, type FileHandle } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { getActiveDeviceProfile, observeActiveDeviceReadLatency } from './device-profile'
import { isDeviceUnavailableFailure, withIoTimeout } from './device-errors'
import { LruMap } from '../util/lru'

/** 默认句柄上限：Windows 与非 SSD 设备上避免长期占用过多文件描述符。 */
const defaultMaxHandles = 32

interface PoolEntry {
    readonly path: string
    readonly handle: FileHandle
}

const handles = new Map<string, PoolEntry>()
const opening = new Map<string, Promise<PoolEntry>>()
const maxHandles = defaultMaxHandles
/** 网络盘单次读超时：超过后按设备不可用快速失败并交给自动监听退避。 */
const networkReadTimeoutMs = 15_000

/**
 * 异步关闭一个句柄，忽略重复关闭错误。
 *
 * @param entry 句柄池条目
 * @returns 无
 */
async function closeEntry(entry: PoolEntry): Promise<void> {
    try {
        await entry.handle.close()
    } catch {
        // 已被设备移除/系统回收：句柄已不可用，继续清理池记录。
    }
}

/**
 * 淘汰超出上限的最旧句柄。
 *
 * @returns 无
 */
async function trim(): Promise<void> {
    while (handles.size > maxHandles) {
        const oldest = handles.keys().next().value
        if (oldest === undefined) {
            break
        }
        const entry = handles.get(oldest)
        handles.delete(oldest)
        if (entry) {
            await closeEntry(entry)
        }
    }
}

/**
 * 获取（或打开）只读句柄；命中时刷新 LRU 顺序。
 *
 * @param path 文件绝对路径
 * @returns 池条目
 */
async function acquire(path: string): Promise<PoolEntry> {
    const cached = handles.get(path)
    if (cached) {
        handles.delete(path)
        handles.set(path, cached)
        return cached
    }
    const pending = opening.get(path)
    if (pending) {
        return pending
    }
    const task = (async () => {
        const handle = await open(path, 'r')
        const entry: PoolEntry = { path, handle }
        handles.set(path, entry)
        return entry
    })()
    opening.set(path, task)
    try {
        const entry = await task
        await trim()
        return entry
    } finally {
        opening.delete(path)
    }
}

/**
 * 关闭指定路径或前缀的句柄，等待已打开句柄释放，确保调用方随后 rename/unlink 安全。
 *
 * @param pathPrefix 文件绝对路径或目录前缀；省略时关闭全部
 * @returns 无
 */
export async function invalidateFdPool(pathPrefix?: string): Promise<void> {
    for (const key of [...readAheadWindows.keys()]) {
        const pathEnd = key.lastIndexOf('|')
        const path = pathEnd < 0 ? key : key.slice(0, pathEnd)
        if (pathPrefix === undefined || path === pathPrefix || path.startsWith(pathPrefix)) {
            readAheadWindows.delete(key)
        }
    }
    const targets: Array<{ key: string; entry?: PoolEntry; task?: Promise<PoolEntry> }> = []
    for (const [key, entry] of handles) {
        if (pathPrefix === undefined || key === pathPrefix || key.startsWith(pathPrefix)) {
            targets.push({ key, entry })
            handles.delete(key)
        }
    }
    for (const [key, task] of opening) {
        if (pathPrefix === undefined || key === pathPrefix || key.startsWith(pathPrefix)) {
            targets.push({ key, task })
            opening.delete(key)
        }
    }
    await Promise.all(
        targets.map(async (target) => {
            if (target.entry) {
                await closeEntry(target.entry)
                return
            }
            if (target.task) {
                try {
                    await closeEntry(await target.task)
                } catch {
                    // 打开失败时没有句柄需要关闭。
                }
            }
        }),
    )
}

/**
 * 在指定偏移读取恰好 length 字节；失败时关闭并丢弃该路径句柄，下一次重开。
 *
 * @param path 文件绝对路径
 * @param offset 文件偏移
 * @param length 期望字节数
 * @returns 读取到的 Buffer
 * @throws {RangeError} 偏移越界或文件被截断时抛出
 */
export async function readFileAt(
    path: string,
    offset: number,
    length: number,
    readAheadBytes = 0,
): Promise<Buffer> {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0) {
        throw new RangeError('文件读取区间非法')
    }
    if (readAheadBytes > 0 && length < readAheadBytes) {
        const windowStart = Math.floor(offset / readAheadBytes) * readAheadBytes
        const key = `${path}|${String(windowStart)}`
        const cached = readAheadWindows.get(key)
        if (cached !== undefined) {
            const from = offset - windowStart
            if (from >= 0 && from + length <= cached.length) {
                return cached.subarray(from, from + length)
            }
        }
    }
    // 仅非 SSD 预读路径记录延迟样本；SSD 热读不付 performance.now 与自适应采样成本。
    const measureLatency = readAheadBytes > 0
    const startedAt = measureLatency ? performance.now() : 0
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const entry = await acquire(path)
            if (readAheadBytes > 0 && length < readAheadBytes) {
                const windowStart = Math.floor(offset / readAheadBytes) * readAheadBytes
                const data = await readWindow(entry, windowStart, readAheadBytes)
                const from = offset - windowStart
                if (data !== null && from >= 0 && from + length <= data.length) {
                    readAheadWindows.set(`${path}|${String(windowStart)}`, data)
                    if (measureLatency) {
                        observeActiveDeviceReadLatency(performance.now() - startedAt)
                    }
                    return data.subarray(from, from + length)
                }
            }
            const buffer = Buffer.allocUnsafe(length)
            const readPromise = entry.handle.read(buffer, 0, length, offset)
            const { bytesRead } =
                getActiveDeviceProfile().kind === 'network'
                    ? await withIoTimeout(readPromise, networkReadTimeoutMs, '网络盘读取')
                    : await readPromise
            if (bytesRead !== length) {
                throw new RangeError('文件读取越界')
            }
            if (measureLatency) {
                observeActiveDeviceReadLatency(performance.now() - startedAt)
            }
            return buffer
        } catch (error) {
            await invalidateFdPool(path)
            // 设备拔出/网络盘超时：立刻失败交给上层退避，第二次尝试只会再等一个超时周期。
            if (isDeviceUnavailableFailure(error)) {
                throw error
            }
            const code = (error as NodeJS.ErrnoException).code
            const retryable =
                code === 'EBADF' || code === 'ENOENT' || code === 'EPIPE' || code === 'EINVAL'
            if (attempt === 0 && retryable) {
                continue
            }
            throw error
        }
    }
    throw new Error('文件句柄重试失败')
}

/** 预读窗口按路径+窗口起点缓存，容量与单窗口字节共同限制峰值内存。 */
const readAheadWindows = new LruMap<string, Buffer>({
    maxEntries: 32,
    maxBytes: 16 * 1024 * 1024,
    sizeOf: (buffer) => buffer.length,
})

/**
 * 顺序填满一个预读窗口；到 EOF 时返回已读部分，空读数返回 null。
 *
 * @param entry 句柄池条目
 * @param start 窗口起点
 * @param length 窗口目标长度
 * @returns 窗口字节；无可读数据时为 null
 */
async function readWindow(entry: PoolEntry, start: number, length: number): Promise<Buffer | null> {
    const buffer = Buffer.allocUnsafe(length)
    let filled = 0
    while (filled < length) {
        const { bytesRead } = await entry.handle.read(
            buffer,
            filled,
            length - filled,
            start + filled,
        )
        if (bytesRead <= 0) {
            break
        }
        filled += bytesRead
    }
    if (filled === 0) {
        return null
    }
    return filled === length ? buffer : buffer.subarray(0, filled)
}
