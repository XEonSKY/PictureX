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

/** 文件元数据探测结果。 */
export interface FileMetadataProbe {
    /** 拍摄时间（毫秒时间戳）；无 EXIF 或解析失败为 null */
    readonly takenAt: number | null
    /** 归一化后的 EXIF 元数据；始终带 `_probed` 标记 */
    readonly meta: Record<string, unknown>
}

/** 单次打开可同时填写的探测结果。 */
interface ProbeCacheEntry {
    image?: ImageSize | null
    takenAt?: number | null
    meta?: FileMetadataProbe
}

/** 元数据提取字段：只保留常见的拍摄参数，不读取 GPS 等隐私信息。 */
const metadataPick = [
    'Make',
    'Model',
    'LensModel',
    'Software',
    'DateTimeOriginal',
    'CreateDate',
    'ModifyDate',
    'ExposureTime',
    'FNumber',
    'ISO',
    'FocalLength',
    'FocalLengthIn35mmFormat',
    'ExposureProgram',
    'ExposureMode',
    'ExposureBiasValue',
    'WhiteBalance',
    'Flash',
    'MeteringMode',
    'Orientation',
    'ColorSpace',
    'ImageDescription',
    'Artist',
    'Copyright',
    'ExifImageWidth',
    'ExifImageHeight',
] as const

/**
 * 归一化 EXIF 字段值：日期转 ISO 字符串，其余保留可序列化的基本类型。
 *
 * @param value 原始字段值
 * @returns 可写入 JSON 的值；不适用时为 null
 */
function normalizeMetaValue(value: unknown): string | number | boolean | null {
    if (value === null || value === undefined) {
        return null
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString()
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null
    }
    if (typeof value === 'string') {
        const trimmed = value.trim()
        return trimmed === '' ? null : trimmed
    }
    if (typeof value === 'boolean') {
        return value
    }
    if (Array.isArray(value)) {
        const parts = value
            .map((item) => normalizeMetaValue(item))
            .filter((item): item is string | number | boolean => item !== null)
        return parts.length > 0 ? parts.join(', ') : null
    }
    return null
}

/**
 * 把 EXIF 时间值解析为毫秒时间戳。
 *
 * @param value Date 或可解析字符串
 * @returns 毫秒时间戳；无法解析为 null
 */
function toTimestamp(value: unknown): number | null {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.getTime()
    }
    if (typeof value === 'string') {
        const parsed = Date.parse(value)
        return Number.isNaN(parsed) ? null : parsed
    }
    return null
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
 * 从图片 EXIF 读取拍摄时间与文件元数据。
 *
 * 只读取文件头部（EXIF 位于头部），不整文件解码；字段归一化后可安全写入 `meta_json`。
 * 始终带 `_probed` 标记，用于区分「已探测但无 EXIF」与「从未探测」。
 *
 * @param path 图片路径
 * @returns 拍摄时间与元数据；读取失败时返回仅含标记的空结果
 */
export async function probeFileMetadata(path: string): Promise<FileMetadataProbe> {
    const fallback: FileMetadataProbe = { takenAt: null, meta: { _probed: true } }
    let fileSize: number
    let mtimeMs: number
    try {
        const info = await stat(path)
        fileSize = info.size
        mtimeMs = info.mtimeMs
    } catch {
        return fallback
    }
    const key = probeCacheKey(path, fileSize, mtimeMs)
    const cached = probeCache.get(key)
    if (cached?.meta !== undefined) {
        return cached.meta
    }
    try {
        const header = await readHead(path, 128 * 1024)
        if (header.length === 0) {
            probeCache.set(key, { ...(cached ?? {}), takenAt: null, meta: fallback })
            return fallback
        }
        const { parse } = await import('exifr')
        const data = (await parse(header, { pick: [...metadataPick] })) as
            Record<string, unknown> | undefined
        const exif: Record<string, unknown> = {}
        for (const field of metadataPick) {
            const normalized = normalizeMetaValue(data?.[field])
            if (normalized !== null) {
                exif[field] = normalized
            }
        }
        const takenAt = toTimestamp(
            data?.['DateTimeOriginal'] ?? data?.['CreateDate'] ?? data?.['ModifyDate'],
        )
        const meta: Record<string, unknown> = {
            _probed: true,
            ...(Object.keys(exif).length > 0 ? { exif } : {}),
        }
        const probe: FileMetadataProbe = { takenAt, meta }
        probeCache.set(key, { ...(cached ?? {}), takenAt, meta: probe })
        return probe
    } catch {
        probeCache.set(key, { ...(cached ?? {}), takenAt: null, meta: fallback })
        return fallback
    }
}
