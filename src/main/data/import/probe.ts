import { open } from 'node:fs/promises'
import { loadSharp } from '../media/image'

/** 图片尺寸。 */
export interface ImageSize {
    /** 宽 */
    readonly width: number
    /** 高 */
    readonly height: number
}

/**
 * 读取文件头部若干字节。
 *
 * @param path 文件路径
 * @param length 读取长度
 * @returns 文件头缓冲
 */
async function readHead(path: string, length: number): Promise<Buffer> {
    const handle = await open(path, 'r')
    try {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, 0)
        return buffer.subarray(0, bytesRead)
    } finally {
        await handle.close()
    }
}

/**
 * 探测图片宽高（任意 sharp 可解析格式）。
 *
 * 统一走 sharp metadata（与缩略图同一解码栈），image-size 已删除。
 * 无法识别或解码失败时返回 null，调用方沿用各自的回落逻辑。
 *
 * @param path 文件路径
 * @returns 尺寸；不支持的格式返回 null
 */
export async function probeImageSize(path: string): Promise<ImageSize | null> {
    const sharp = await loadSharp()
    try {
        const metadata = await sharp(path).metadata()
        // 旧实现只放行 png/jpeg/gif，WebP/HEIC/AVIF/BMP 被丢弃致入库尺寸为 1×1（ENG-05）。
        if (metadata.width === undefined || metadata.height === undefined) {
            return null
        }
        return { width: metadata.width, height: metadata.height }
    } catch {
        return null
    }
}

/**
 * 从图片 EXIF 读取拍摄时间。
 *
 * 优先 DateTimeOriginal，其次 CreateDate 与 ModifyDate；解析失败返回 null。
 *
 * @param path 图片路径
 * @returns 毫秒时间戳；无 EXIF 或解析失败返回 null
 */
export async function probeTakenAt(path: string): Promise<number | null> {
    try {
        const header = await readHead(path, 256 * 1024)
        if (header.length === 0) {
            return null
        }
        const { parse } = await import('exifr')
        const data = (await parse(header, {
            pick: ['DateTimeOriginal', 'CreateDate', 'ModifyDate'],
        })) as
            | {
                  DateTimeOriginal?: unknown
                  CreateDate?: unknown
                  ModifyDate?: unknown
              }
            | undefined
        const value = data?.DateTimeOriginal ?? data?.CreateDate ?? data?.ModifyDate
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
            return value.getTime()
        }
        if (typeof value === 'string') {
            const time = Date.parse(value)
            if (!Number.isNaN(time)) {
                return time
            }
        }
        return null
    } catch {
        return null
    }
}
