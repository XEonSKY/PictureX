import { closeSync, openSync, readSync, statSync } from 'node:fs'

/**
 * 读取文件前若干字节。
 *
 * @param path 文件路径
 * @param length 最大长度
 * @returns 文件头
 */
function readHead(path: string, length: number): Buffer {
    const fd = openSync(path, 'r')
    try {
        const size = statSync(path).size
        const buffer = Buffer.alloc(Math.min(length, size))
        readSync(fd, buffer, 0, buffer.length, 0)
        return buffer
    } finally {
        closeSync(fd)
    }
}

/**
 * 在 TIFF 结构中查找缩略图偏移与长度。
 *
 * @param tiff TIFF 数据，起始为大端或小端标识
 * @param base 在文件中的绝对偏移
 * @returns 缩略图绝对偏移与长度
 */
function findThumbnail(tiff: Buffer, base: number): { offset: number; length: number } | null {
    if (tiff.length < 8) {
        return null
    }
    const order = tiff.subarray(0, 2).toString('ascii')
    const little = order === 'II'
    if (!little && order !== 'MM') {
        return null
    }
    const read16 = (offset: number): number =>
        little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset)
    const read32 = (offset: number): number =>
        little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset)

    const ifdOffset = read32(4)
    if (ifdOffset + 2 > tiff.length) {
        return null
    }
    const count = read16(ifdOffset)
    let thumbOffset = 0
    let thumbLength = 0
    for (let index = 0; index < count; index += 1) {
        const entry = ifdOffset + 2 + index * 12
        if (entry + 12 > tiff.length) {
            break
        }
        const tag = read16(entry)
        if (tag === 0x0201) {
            thumbOffset = read32(entry + 8)
        } else if (tag === 0x0202) {
            thumbLength = read32(entry + 8)
        }
    }
    if (thumbOffset === 0 || thumbLength === 0) {
        return null
    }
    return { offset: base + thumbOffset, length: thumbLength }
}

/**
 * 从 JPEG 中提取 EXIF 内嵌缩略图。
 *
 * @param path JPEG 路径
 * @returns 缩略图字节；无 EXIF 缩略图或非 JPEG 返回 null
 */
export function readJpegThumbnail(path: string): Buffer | null {
    let buffer: Buffer
    try {
        buffer = readHead(path, 512 * 1024)
    } catch {
        return null
    }
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
        return null
    }
    let offset = 2
    while (offset + 4 <= buffer.length) {
        if (buffer[offset] !== 0xff) {
            offset += 1
            continue
        }
        const marker = buffer[offset + 1] as number
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) {
            offset += 2
            continue
        }
        const length = buffer.readUInt16BE(offset + 2)
        if (marker === 0xe1) {
            const segment = buffer.subarray(offset + 4, offset + 2 + length)
            if (segment.subarray(0, 6).toString('ascii') === 'Exif\u0000\u0000') {
                const tiff = segment.subarray(6)
                const found = findThumbnail(tiff, offset + 4 + 6)
                if (!found) {
                    return null
                }
                if (found.offset + found.length > buffer.length) {
                    buffer = readHead(path, found.offset + found.length)
                }
                return buffer.subarray(found.offset, found.offset + found.length)
            }
        }
        offset += 2 + length
    }
    return null
}

/**
 * 读取远程预览帧，优先内嵌缩略图。
 *
 * @param path 媒体路径
 * @returns 预览字节；不支持返回 null
 */
export function readPreviewFrame(path: string): Buffer | null {
    return readJpegThumbnail(path)
}
