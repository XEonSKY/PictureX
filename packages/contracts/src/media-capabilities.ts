/**
 * 媒体能力表的唯一真源。
 *
 * 查看器、`pxfile://` 协议与文件关联各自维护过一份扩展名清单，结果互相不一致：
 * 查看器允许 TIFF/RAW 却没有转码管线，`pxfile` 又拒绝 SVG，用户看到的是「能选但打不开」。
 * 这里按「Chromium 能否直接渲染」定义能力，三处共同引用。
 */

/** 可直接渲染的图片扩展名；Chromium 原生解码，无需转码。 */
export const previewableImageExtensions: readonly string[] = [
    'jpg',
    'jpeg',
    'png',
    'apng',
    'webp',
    'gif',
    'bmp',
    'avif',
    'heic',
    'heif',
    'svg',
    'ico',
]

/** 可直接播放的视频扩展名。 */
export const previewableVideoExtensions: readonly string[] = ['mp4', 'mov', 'webm', 'mkv']

/**
 * 注册文件关联的扩展名。
 *
 * 与可预览能力保持一致：关联了却打不开，比不关联更糟。
 */
export const fileAssociationExtensions: readonly string[] = [
    ...previewableImageExtensions,
    ...previewableVideoExtensions,
]

/**
 * 导入引擎支持的媒体扩展名。
 *
 * 与 `packages/core` 的扫描器保持一致：预览能力还包含 SVG/ICO，
 * 但导入管线不处理这两种格式，界面据此提前提示非媒体文件。
 */
export const importableMediaExtensions: readonly string[] = [
    'jpg',
    'jpeg',
    'png',
    'webp',
    'gif',
    'bmp',
    'avif',
    'heic',
    'heif',
    'mp4',
    'mov',
    'webm',
    'mkv',
]

/** 导入媒体扩展名集合，判断热路径用。 */
const importableSet = new Set(importableMediaExtensions)

/** 图片扩展名集合，判断热路径用。 */
const imageSet = new Set(previewableImageExtensions)

/** 视频扩展名集合。 */
const videoSet = new Set(previewableVideoExtensions)

/**
 * 规整扩展名：去掉前导点、统一小写。
 *
 * @param value 扩展名或文件名后缀
 * @returns 规整后的扩展名
 */
function normalizeExtension(value: string): string {
    return value.replace(/^\./, '').toLowerCase()
}

/**
 * 按扩展名判断可预览的媒体类型。
 *
 * @param extension 扩展名，可带前导点，大小写不敏感
 * @returns 图片返回 image，视频返回 video，不支持返回 null
 */
export function previewableMediaKind(extension: string): 'image' | 'video' | null {
    const normalized = normalizeExtension(extension)
    if (imageSet.has(normalized)) {
        return 'image'
    }
    if (videoSet.has(normalized)) {
        return 'video'
    }
    return null
}

/**
 * 判断扩展名是否允许通过 `pxfile://` 预览。
 *
 * @param extension 扩展名，可带前导点
 * @returns 是否允许
 */
export function isPreviewableExtension(extension: string): boolean {
    return previewableMediaKind(extension) !== null
}

/**
 * 判断扩展名是否可被导入引擎接收。
 *
 * @param extension 扩展名，可带前导点
 * @returns 是否可导入
 */
export function isImportableMediaExtension(extension: string): boolean {
    return importableSet.has(normalizeExtension(extension))
}

/**
 * 按扩展名判断导入媒体类型。
 *
 * @param extension 扩展名，可带前导点，大小写不敏感
 * @returns 图片返回 image，视频返回 video，不支持返回 null
 */
export function importableMediaKind(extension: string): 'image' | 'video' | null {
    const normalized = normalizeExtension(extension)
    if (!importableSet.has(normalized)) {
        return null
    }
    if (videoSet.has(normalized)) {
        return 'video'
    }
    return 'image'
}
