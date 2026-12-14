/**
 * 媒体扩展名与 MIME 的共享映射。
 *
 * 扫描、关联相册、Pixiv 下载与远程缓存都从这里取表，避免各自维护一份后出现格式漂移。
 */

/** 媒体类型。 */
export type MediaKind = 'image' | 'video'

/** 扩展名识别结果。 */
export interface DetectedMedia {
    /** MIME 类型 */
    readonly mime: string
    /** 媒体类型 */
    readonly kind: MediaKind
}

/** MIME 转扩展名选项。 */
export interface MimeToExtensionOptions {
    /** 是否接受非标准的 `image/jpg` 别名，默认不接受 */
    readonly jpgAlias?: boolean
}

/** 扩展名到 MIME 的完整映射，键为小写且不含点。 */
const mimeByExtension: Readonly<Record<string, string>> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
}

/** 图片扩展名。 */
const imageExtensions: ReadonlySet<string> = new Set([
    'jpg',
    'jpeg',
    'png',
    'webp',
    'gif',
    'bmp',
    'avif',
    'heic',
    'heif',
])

/** 视频扩展名。 */
const videoExtensions: ReadonlySet<string> = new Set(['mp4', 'mov', 'webm', 'mkv'])

/** 动图帧与转码产物可落盘的常用图片扩展名。 */
const commonImageExtensions: ReadonlySet<string> = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif'])

/** MIME 到扩展名的映射，用于按响应类型推导落盘后缀。 */
const extensionByMime: Readonly<Record<string, string>> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
}

/** 非标准的 JPEG MIME 别名，部分图床会返回。 */
const JPG_MIME_ALIAS = 'image/jpg'

/**
 * 规范化扩展名：转小写并去掉前导点。
 *
 * @param ext 扩展名
 * @returns 规范化后的扩展名
 */
function normalizeExtension(ext: string): string {
    return ext.toLowerCase().replace(/^\./, '')
}

/**
 * 常用图片扩展名转 MIME。
 *
 * 只接受 jpg、jpeg、png、webp、gif，与动图帧、转码产物的既有落盘范围一致；
 * 其他扩展名返回 null，由调用方保留各自的回落值。
 *
 * @param ext 扩展名，可带点
 * @returns MIME 类型；不在常用图片范围内返回 null
 */
export function commonImageExtensionToMime(ext: string): string | null {
    const normalized = normalizeExtension(ext)
    return commonImageExtensions.has(normalized) ? (mimeByExtension[normalized] ?? null) : null
}

/**
 * MIME 转扩展名。
 *
 * @param mime MIME 类型，可带参数
 * @param options 别名选项
 * @returns 扩展名；不在映射内返回 null
 */
export function mimeToExtension(mime: string, options: MimeToExtensionOptions = {}): string | null {
    const normalized = mime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (options.jpgAlias === true && normalized === JPG_MIME_ALIAS) {
        return 'jpg'
    }
    return extensionByMime[normalized] ?? null
}

/**
 * 按扩展名识别媒体类型。
 *
 * @param ext 扩展名，可带点
 * @returns MIME 与媒体类型；不支持返回 null
 */
export function detectMedia(ext: string): DetectedMedia | null {
    const normalized = normalizeExtension(ext)
    const mime = mimeByExtension[normalized]
    if (mime === undefined) {
        return null
    }
    if (imageExtensions.has(normalized)) {
        return { mime, kind: 'image' }
    }
    if (videoExtensions.has(normalized)) {
        return { mime, kind: 'video' }
    }
    return null
}
