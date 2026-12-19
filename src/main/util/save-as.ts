import { extname } from 'node:path'
import { saveBytesPayloadSchema, saveMediaPayloadSchema } from '../../renderer/contracts'

/** 保存对话框的文件过滤器，与 Electron 的 FileFilter 同构。 */
export interface SaveFilter {
    /** 过滤器名称，例如「PNG 图片」。 */
    name: string
    /** 允许的扩展名，不带点。 */
    extensions: string[]
}

/** 另存为请求：把已有媒体复制到新位置。 */
export interface SaveMediaRequest {
    /** 源媒体的签名地址（pxasset:// 或 pxfile://）。 */
    sourceUrl: string
    /** 保存对话框的默认文件名。 */
    suggestedName: string
    /** 文件类型过滤器。 */
    filters: SaveFilter[]
}

/** 写出字节请求：把内存中的内容（例如编辑后的图片）写到磁盘。 */
export interface SaveBytesRequest {
    /** 文件内容。 */
    bytes: Uint8Array
    /** 保存对话框的默认文件名。 */
    suggestedName: string
    /** 文件类型过滤器。 */
    filters: SaveFilter[]
}

/** 单个过滤器允许的扩展名上限。 */
const maxExtensions = 8

/**
 * 清洗文件名：去掉路径分隔符与 Windows 非法字符，保留中文与空格。
 *
 * @param name 原始名称
 * @param fallback 清洗后为空时的兜底名称
 * @returns 可用于对话框默认值的文件名
 */
export function sanitizeFileName(name: string, fallback = 'picturex'): string {
    const cleaned = Array.from(name)
        // 控制字符（含 0x00–0x1f）在文件名里非法，直接丢弃，避免写出后无法打开。
        .filter((char) => (char.codePointAt(0) ?? 0) >= 0x20)
        .join('')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120)
    return cleaned === '' ? fallback : cleaned
}

/**
 * 解析过滤器数组，非法项直接丢弃。
 *
 * @param value 未知入参
 * @returns 合法过滤器列表
 */
export function parseFilters(value: unknown): SaveFilter[] {
    if (!Array.isArray(value)) {
        return []
    }
    const filters: SaveFilter[] = []
    for (const item of value.slice(0, 8)) {
        if (typeof item !== 'object' || item === null) {
            continue
        }
        const record = item as Record<string, unknown>
        const name = typeof record.name === 'string' ? record.name.trim().slice(0, 40) : ''
        const extensions = Array.isArray(record.extensions)
            ? record.extensions
                  .filter((ext): ext is string => typeof ext === 'string')
                  .map((ext) => ext.replace(/^\./, '').toLowerCase())
                  .filter((ext) => /^[a-z0-9]{1,8}$/.test(ext))
                  .slice(0, maxExtensions)
            : []
        if (name !== '' && extensions.length > 0) {
            filters.push({ name, extensions })
        }
    }
    return filters
}

/**
 * 解析「复制媒体」请求。
 *
 * @param payload 渲染层入参
 * @returns 合法请求；非法返回 null
 */
export function parseSaveMediaRequest(payload: unknown): SaveMediaRequest | null {
    const parsed = saveMediaPayloadSchema.safeParse(payload)
    if (!parsed.success) {
        return null
    }
    return {
        sourceUrl: parsed.data.sourceUrl,
        suggestedName: sanitizeFileName(parsed.data.suggestedName),
        filters: parseFilters(parsed.data.filters),
    }
}

/**
 * 解析「写出字节」请求。
 *
 * @param payload 渲染层入参
 * @returns 合法请求；非法返回 null
 */
export function parseSaveBytesRequest(payload: unknown): SaveBytesRequest | null {
    const parsed = saveBytesPayloadSchema.safeParse(payload)
    if (!parsed.success) {
        return null
    }
    const bytes = parsed.data.bytes
    // 单次写出上限 512MB，避免渲染层误传超大缓冲把主进程撑爆。
    if (bytes.byteLength === 0 || bytes.byteLength > 512 * 1024 * 1024) {
        return null
    }
    return {
        bytes,
        suggestedName: sanitizeFileName(parsed.data.suggestedName),
        filters: parseFilters(parsed.data.filters),
    }
}

/**
 * 按扩展名给出默认文件名：原名没有扩展名时补上。
 *
 * @param name 文件名
 * @param extension 扩展名，可带点
 * @returns 带扩展名的文件名
 */
export function ensureExtension(name: string, extension: string): string {
    const ext = extension.replace(/^\./, '').toLowerCase()
    if (ext === '') {
        return name
    }
    return extname(name).toLowerCase() === `.${ext}` ? name : `${name}.${ext}`
}
