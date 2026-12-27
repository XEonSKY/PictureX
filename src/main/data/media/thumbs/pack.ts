import { crc32 as zlibCrc32 } from 'node:zlib'
import { open as openFile, stat, writeFile, appendFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { LruMap } from '../../util/lru'
import { inspectLocalFile } from '../local-file'

/** 缩略图 pack 魔数。 */
export const thumbPackMagic = Buffer.from('PXTHUMB1')

/** pack 中的缩略图位置。 */
export interface ThumbEntry {
    /** 数据起始偏移 */
    readonly offset: number
    /** 数据长度 */
    readonly length: number
    /** CRC32 校验值 */
    readonly crc32: number
}

/**
 * 扫描结果缓存。
 *
 * 回收与诊断会反复扫同一个 pack；条目只在文件被重写时变化，按「大小 + mtime」
 * 失效即可，避免每次都把整包读一遍重算 CRC。缓存只存偏移与校验值，不存图片数据。
 */
const entryCache = new LruMap<
    string,
    { size: number; mtimeMs: number; ino: number; entries: ThumbEntry[] }
>({ maxEntries: 256 })

/** 每个 pack 的追加互斥链：base 偏移按上一批写入完成后的文件大小计算，并发追加必须排队。 */
const appendLocks = new Map<string, Promise<unknown>>()

/**
 * 串行执行同一个 pack 的追加或压缩，防止并发批的偏移互相踩踏。
 *
 * @typeParam R 任务返回值
 * @param path pack 路径
 * @param task 追加/压缩任务
 * @returns 任务结果
 */
export async function withThumbPackLock<R>(path: string, task: () => Promise<R>): Promise<R> {
    const previous = appendLocks.get(path) ?? Promise.resolve()
    const next = previous.then(task, task)
    appendLocks.set(
        path,
        next.catch(() => undefined),
    )
    return next
}

/**
 * 计算 CRC32。
 *
 * @param data 数据
 * @returns CRC32 值
 */
export function crc32(data: Buffer): number {
    // Node 26 内置原生 CRC32：4MB pack 的校验从 JS 循环换成 C 实现。
    return zlibCrc32(data) >>> 0
}

/**
 * 确保 pack 文件存在并写入魔数头。
 *
 * @param path pack 路径
 * @returns 无
 */
async function ensureThumbPack(path: string): Promise<void> {
    if (!existsSync(path)) {
        await writeFile(path, thumbPackMagic)
    }
}

/**
 * 批量追加缩略图，返回各自位置。
 *
 * 一次打开与一次写入，避免逐张打开文件；适合导入后的后台批量落盘。
 *
 * @param path pack 路径
 * @param items 缩略图字节列表
 * @returns 位置信息列表
 */
export async function appendThumbs(path: string, items: readonly Buffer[]): Promise<ThumbEntry[]> {
    return withThumbPackLock(path, () => appendThumbsWithinLock(path, items))
}

/**
 * 在已持有 pack 锁时追加条目，供需要把追加与索引提交放进同一临界区的调用方使用。
 *
 * @param path pack 路径
 * @param items 缩略图字节列表
 * @returns 位置信息列表
 */
export async function appendThumbsWithinLock(
    path: string,
    items: readonly Buffer[],
): Promise<ThumbEntry[]> {
    if (items.length === 0) {
        return []
    }
    await ensureThumbPack(path)
    const base = (await stat(path)).size
    const chunks: Buffer[] = []
    const entries: ThumbEntry[] = []
    let offset = base
    for (const data of items) {
        const header = Buffer.alloc(4)
        header.writeUInt32LE(data.length, 0)
        chunks.push(header, data)
        entries.push({ offset: offset + 4, length: data.length, crc32: crc32(data) })
        offset += 4 + data.length
    }
    await appendFile(path, Buffer.concat(chunks))
    return entries
}

/**
 * 追加一张缩略图，返回其位置。
 *
 * @param path pack 路径
 * @param data 缩略图字节
 * @returns 位置信息
 */
export async function appendThumb(path: string, data: Buffer): Promise<ThumbEntry> {
    return (await appendThumbs(path, [data]))[0] as ThumbEntry
}

/**
 * 读取一张缩略图并校验 CRC。
 *
 * @param path pack 路径
 * @param entry 位置信息
 * @returns 缩略图字节
 * @throws {RangeError} 偏移越界时抛出
 * @throws {Error} CRC 校验失败时抛出
 */
export async function readThumb(path: string, entry: ThumbEntry): Promise<Buffer> {
    if (entry.offset < thumbPackMagic.length || entry.length <= 0) {
        throw new RangeError('缩略图索引越界')
    }
    const handle = await openFile(path, 'r')
    try {
        const buffer = Buffer.alloc(entry.length)
        // 不再先 stat 一次：读到的字节数不足即说明偏移越界或文件被截断，
        // 对每张缩略图省掉一次系统调用（网格首屏可达上百次）。
        const { bytesRead } = await handle.read(buffer, 0, entry.length, entry.offset)
        if (bytesRead !== entry.length) {
            throw new RangeError('缩略图索引越界')
        }
        if (crc32(buffer) !== entry.crc32) {
            throw new Error('缩略图 CRC32 校验失败')
        }
        return buffer
    } finally {
        await handle.close()
    }
}

/**
 * 扫描 pack 中的全部条目。
 *
 * 文件缺失、为空、被截断到只剩半截数据或魔数不匹配时一律返回空列表：
 * 这些情况来自用户清理数据根或写入中断，调用方只需按「没有条目」降级，
 * 不能让回收或诊断流程因为一个坏文件整体失败。
 *
 * @param path pack 路径
 * @returns 条目列表；文件不可用时为空
 */
export async function listThumbEntries(path: string): Promise<ThumbEntry[]> {
    const inspection = inspectLocalFile(path, {
        minBytes: thumbPackMagic.length + 1,
        magic: thumbPackMagic,
    })
    if (inspection.state !== 'ready') {
        return []
    }
    const size = inspection.size
    // 重写 pack 走「写新文件再改名」，inode 会变；再叠上大小与 mtime 兜住原地改写。
    const stat_ = await stat(path)
    const cached = entryCache.get(path)
    if (
        cached &&
        cached.size === size &&
        cached.mtimeMs === stat_.mtimeMs &&
        cached.ino === stat_.ino
    ) {
        return [...cached.entries]
    }
    const handle = await openFile(path, 'r')
    try {
        const entries: ThumbEntry[] = []
        let offset = thumbPackMagic.length
        const header = Buffer.alloc(4)
        const scratch = Buffer.allocUnsafe(1024 * 1024)
        while (offset + 4 <= size) {
            await handle.read(header, 0, 4, offset)
            const length = header.readUInt32LE(0)
            const dataOffset = offset + 4
            if (length <= 0 || dataOffset + length > size) {
                break
            }
            let crc = 0
            let remaining = length
            let position = dataOffset
            while (remaining > 0) {
                const want = Math.min(scratch.length, remaining)
                const read = await handle.read(scratch, 0, want, position)
                if (read.bytesRead <= 0) {
                    break
                }
                // 分块读取时把上一块的 CRC 作为初值继续累积，仍是原生实现。
                crc = zlibCrc32(scratch.subarray(0, read.bytesRead), crc)
                position += read.bytesRead
                remaining -= read.bytesRead
            }
            entries.push({
                offset: dataOffset,
                length,
                crc32: crc >>> 0,
            })
            offset = dataOffset + length
        }
        entryCache.set(path, { size, mtimeMs: stat_.mtimeMs, ino: stat_.ino, entries })
        return entries
    } finally {
        await handle.close()
    }
}

/**
 * 校验 pack 的完整条目链：从魔数后逐条读取长度，要求恰好消费到文件末尾。
 *
 * `listThumbEntries` 对截断文件会降级返回已读部分；健康检查需要区分“部分可读”与完整包，
 * 否则中段损坏的 pack 会一直保持 ready 状态。
 *
 * @param path pack 路径
 * @returns 结构完整时为 true
 */
export async function isThumbPackStructureValid(path: string): Promise<boolean> {
    const inspection = inspectLocalFile(path, {
        minBytes: thumbPackMagic.length + 1,
        magic: thumbPackMagic,
    })
    if (inspection.state !== 'ready') {
        return false
    }
    let handle: FileHandle | undefined
    try {
        handle = await openFile(path, 'r')
        const size = inspection.size
        const header = Buffer.alloc(4)
        let offset = thumbPackMagic.length
        while (offset + 4 <= size) {
            const { bytesRead } = await handle.read(header, 0, 4, offset)
            if (bytesRead !== 4) {
                return false
            }
            const length = header.readUInt32LE(0)
            if (length <= 0 || offset + 4 + length > size) {
                return false
            }
            offset += 4 + length
        }
        return offset === size
    } catch {
        return false
    } finally {
        await handle?.close()
    }
}

/**
 * 按保留条目重写 pack，用于垃圾回收。
 *
 * @param source 源 pack 路径
 * @param target 目标 pack 路径
 * @param entries 需要保留的条目
 * @returns 新条目在目标 pack 中的位置
 */
export async function rewriteThumbPack(
    source: string,
    target: string,
    entries: readonly ThumbEntry[],
): Promise<ThumbEntry[]> {
    const sourceHandle: FileHandle = await openFile(source, 'r')
    const targetHandle: FileHandle = await openFile(target, 'w')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    const rewritten: ThumbEntry[] = []
    try {
        await targetHandle.write(thumbPackMagic)
        const sourceSize = (await stat(source)).size
        let outputOffset = thumbPackMagic.length
        for (const entry of entries) {
            if (entry.offset < thumbPackMagic.length || entry.offset + entry.length > sourceSize) {
                throw new RangeError('缩略图索引越界')
            }
            let crc = 0
            let remaining = entry.length
            let position = entry.offset
            while (remaining > 0) {
                const length = Math.min(chunk.length, remaining)
                const read = await sourceHandle.read(chunk, 0, length, position)
                if (read.bytesRead <= 0) {
                    throw new Error('缩略图读取意外结束')
                }
                const view = chunk.subarray(0, read.bytesRead)
                // 小条目整条读写：CRC 与写入共用同一视图，省一次 zlib 调用。
                if (remaining === read.bytesRead) {
                    crc = zlibCrc32(view)
                } else {
                    crc = zlibCrc32(view, crc)
                }
                await targetHandle.write(view)
                position += read.bytesRead
                remaining -= read.bytesRead
                outputOffset += read.bytesRead
            }
            const computed = crc >>> 0
            if (computed !== entry.crc32) {
                throw new Error('缩略图 CRC32 校验失败')
            }
            rewritten.push({
                offset: outputOffset - entry.length,
                length: entry.length,
                crc32: entry.crc32,
            })
        }
        await targetHandle.sync()
    } finally {
        await sourceHandle.close()
        await targetHandle.close()
    }
    return rewritten
}
