import { open, stat } from 'node:fs/promises'
import { loadSharp } from '../media/image'
import { LruMap } from '../util/lru'

/** 图片尺寸。 */
export interface ImageSize {
    /** 宽 */
    readonly width: number
    /** 高 */
    readonly height: number
}

/** 单次打开可同时填写的探测结果。 */
interface ProbeCacheEntry {
    image?: ImageSize | null
    takenAt?: number | null
}

/** 探测结果缓存：按「路径 + 大小 + mtime」失效，避免分析/写入/关联再次打开同一文件。 */
const probeCache = new LruMap<string, ProbeCacheEntry>({
    maxEntries: 2048,
})

/**
 * 生成探测缓存键。
 *
 * @param path 文件路径
 * @param fileSize 字节数
 * @param mtimeMs 修改时间
 * @returns 缓存键
 */
function probeCacheKey(path: string, fileSize: number, mtimeMs: number): string {
    return `${path}|${String(fileSize)}|${String(mtimeMs)}`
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
    let fileSize: number
    let mtimeMs: number
    try {
        const info = await stat(path)
        fileSize = info.size
        mtimeMs = info.mtimeMs
    } catch {
        return null
    }
    const key = probeCacheKey(path, fileSize, mtimeMs)
    const cached = probeCache.get(key)
    if (cached?.image !== undefined) {
        return cached.image
    }
    const sharp = await loadSharp()
    try {
        const metadata = await sharp(path).metadata()
        // 旧实现只放行 png/jpeg/gif，WebP/HEIC/AVIF/BMP 被丢弃致入库尺寸为 1×1（ENG-05）。
        if (metadata.width === undefined || metadata.height === undefined) {
            probeCache.set(key, { ...(cached ?? {}), image: null })
            return null
        }
        const image = { width: metadata.width, height: metadata.height }
        probeCache.set(key, { ...(cached ?? {}), image })
        return image
    } catch {
        probeCache.set(key, { ...(cached ?? {}), image: null })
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
    let fileSize: number
    let mtimeMs: number
    try {
        const info = await stat(path)
        fileSize = info.size
        mtimeMs = info.mtimeMs
    } catch {
        return null
    }
    const key = probeCacheKey(path, fileSize, mtimeMs)
    const cached = probeCache.get(key)
    if (cached?.takenAt !== undefined) {
        return cached.takenAt
    }
    try {
        const header = await readHead(path, 256 * 1024)
        if (header.length === 0) {
            probeCache.set(key, { ...(cached ?? {}), takenAt: null })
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
            const takenAt = value.getTime()
            probeCache.set(key, { ...(cached ?? {}), takenAt })
            return takenAt
        }
        if (typeof value === 'string') {
            const time = Date.parse(value)
            if (!Number.isNaN(time)) {
                probeCache.set(key, { ...(cached ?? {}), takenAt: time })
                return time
            }
        }
        probeCache.set(key, { ...(cached ?? {}), takenAt: null })
        return null
    } catch {
        probeCache.set(key, { ...(cached ?? {}), takenAt: null })
        return null
    }
}
