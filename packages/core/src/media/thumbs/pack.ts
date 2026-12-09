import {
    appendFileSync,
    existsSync,
    fsyncSync,
    openSync,
    closeSync,
    readSync,
    statSync,
    writeFileSync,
    writeSync,
} from 'node:fs'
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
const entryCache = new Map<
    string,
    { size: number; mtimeMs: number; ino: number; entries: ThumbEntry[] }
>()

/** 扫描结果缓存上限；相册多、档位多时避免无限增长。 */
const entryCacheLimit = 256

/** CRC32 查表。 */
const crcTable = ((): Uint32Array => {
    const table = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
        let value = index
        for (let bit = 0; bit < 8; bit += 1) {
            value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
        }
        table[index] = value >>> 0
    }
    return table
})()

/**
 * 计算 CRC32。
 *
 * @param data 数据
 * @returns CRC32 值
 */
export function crc32(data: Buffer): number {
    let crc = 0xffffffff
    for (let index = 0; index < data.length; index += 1) {
        crc = (crcTable[(crc ^ (data[index] as number)) & 0xff] as number) ^ (crc >>> 8)
    }
    return (crc ^ 0xffffffff) >>> 0
}

/**
 * 确保 pack 文件存在并写入魔数头。
 *
 * @param path pack 路径
 * @returns 无
 */
export function ensureThumbPack(path: string): void {
    if (!existsSync(path)) {
        writeFileSync(path, thumbPackMagic)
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
export function appendThumbs(path: string, items: readonly Buffer[]): ThumbEntry[] {
    if (items.length === 0) {
        return []
    }
    ensureThumbPack(path)
    const base = statSync(path).size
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
    appendFileSync(path, Buffer.concat(chunks))
    return entries
}

/**
 * 追加一张缩略图，返回其位置。
 *
 * @param path pack 路径
 * @param data 缩略图字节
 * @returns 位置信息
 */
export function appendThumb(path: string, data: Buffer): ThumbEntry {
    return appendThumbs(path, [data])[0] as ThumbEntry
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
export function readThumb(path: string, entry: ThumbEntry): Buffer {
    const size = statSync(path).size
    if (entry.offset < thumbPackMagic.length || entry.offset + entry.length > size) {
        throw new RangeError('缩略图索引越界')
    }
    const fd = openSync(path, 'r')
    try {
        const buffer = Buffer.alloc(entry.length)
        readSync(fd, buffer, 0, entry.length, entry.offset)
        if (crc32(buffer) !== entry.crc32) {
            throw new Error('缩略图 CRC32 校验失败')
        }
        return buffer
    } finally {
        closeSync(fd)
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
export function listThumbEntries(path: string): ThumbEntry[] {
    const inspection = inspectLocalFile(path, {
        minBytes: thumbPackMagic.length + 1,
        magic: thumbPackMagic,
    })
    if (inspection.state !== 'ready') {
        return []
    }
    const size = inspection.size
    // 重写 pack 走「写新文件再改名」，inode 会变；再叠上大小与 mtime 兜住原地改写。
    const stat = statSync(path)
    const cached = entryCache.get(path)
    if (
        cached &&
        cached.size === size &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ino === stat.ino
    ) {
        return [...cached.entries]
    }
    const fd = openSync(path, 'r')
    try {
        const entries: ThumbEntry[] = []
        let offset = thumbPackMagic.length
        const header = Buffer.alloc(4)
        const scratch = Buffer.allocUnsafe(1024 * 1024)
        while (offset + 4 <= size) {
            readSync(fd, header, 0, 4, offset)
            const length = header.readUInt32LE(0)
            const dataOffset = offset + 4
            if (length <= 0 || dataOffset + length > size) {
                break
            }
            let crc = 0xffffffff
            let remaining = length
            let position = dataOffset
            while (remaining > 0) {
                const want = Math.min(scratch.length, remaining)
                const read = readSync(fd, scratch, 0, want, position)
                if (read <= 0) {
                    break
                }
                const view = scratch.subarray(0, read)
                for (let index = 0; index < view.length; index += 1) {
                    crc = (crcTable[(crc ^ (view[index] as number)) & 0xff] as number) ^ (crc >>> 8)
                }
                position += read
                remaining -= read
            }
            entries.push({
                offset: dataOffset,
                length,
                crc32: (crc ^ 0xffffffff) >>> 0,
            })
            offset = dataOffset + length
        }
        if (entryCache.size >= entryCacheLimit) {
            const oldest = entryCache.keys().next().value
            if (oldest !== undefined) {
                entryCache.delete(oldest)
            }
        }
        entryCache.set(path, { size, mtimeMs: stat.mtimeMs, ino: stat.ino, entries })
        return entries
    } finally {
        closeSync(fd)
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
export function rewriteThumbPack(
    source: string,
    target: string,
    entries: readonly ThumbEntry[],
): ThumbEntry[] {
    const sourceFd = openSync(source, 'r')
    const targetFd = openSync(target, 'w')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    const rewritten: ThumbEntry[] = []
    try {
        writeSync(targetFd, thumbPackMagic)
        const sourceSize = statSync(source).size
        let outputOffset = thumbPackMagic.length
        for (const entry of entries) {
            if (entry.offset < thumbPackMagic.length || entry.offset + entry.length > sourceSize) {
                throw new RangeError('缩略图索引越界')
            }
            let crc = 0xffffffff
            let remaining = entry.length
            let position = entry.offset
            while (remaining > 0) {
                const length = Math.min(chunk.length, remaining)
                const read = readSync(sourceFd, chunk, 0, length, position)
                if (read <= 0) {
                    throw new Error('缩略图读取意外结束')
                }
                const view = chunk.subarray(0, read)
                for (let index = 0; index < view.length; index += 1) {
                    crc = (crcTable[(crc ^ (view[index] as number)) & 0xff] as number) ^ (crc >>> 8)
                }
                writeSync(targetFd, view)
                position += read
                remaining -= read
                outputOffset += read
            }
            const computed = (crc ^ 0xffffffff) >>> 0
            if (computed !== entry.crc32) {
                throw new Error('缩略图 CRC32 校验失败')
            }
            rewritten.push({
                offset: outputOffset - entry.length,
                length: entry.length,
                crc32: entry.crc32,
            })
        }
        fsyncSync(targetFd)
    } finally {
        closeSync(sourceFd)
        closeSync(targetFd)
    }
    return rewritten
}
