import { createRequire } from 'node:module'
import { mainLogger } from '../lib/logger'
import { readFile, stat } from 'node:fs/promises'

/** 预览转换允许的最大输入字节数：超过则拒绝，避免整文件读进主进程内存。 */
const maxPreviewInputBytes = 512 * 1024 * 1024
import { extname } from 'node:path'

/** heic-convert 转换参数。 */
interface HeicConvertOptions {
    /** 输入 HEIC 字节 */
    readonly buffer: Buffer
    /** 输出格式 */
    readonly format: 'JPEG'
    /** 质量，0 到 1 */
    readonly quality?: number
}

/** heic-convert 转换函数。 */
type HeicConvert = (options: HeicConvertOptions) => Promise<ArrayBuffer | Uint8Array>

/**
 * 用 sharp 把 TIFF/RAW 转成 JPEG。
 *
 * sharp 依赖原生二进制，按需动态加载：不打开这类文件时不进入启动路径。
 *
 * @param input 原文件字节
 * @returns JPEG 字节；依赖缺失或解码失败时为 null
 */
async function convertWithSharp(input: Buffer): Promise<Buffer | null> {
    try {
        const module = await import('sharp')
        return await module.default(input).rotate().jpeg({ quality: 90 }).toBuffer()
    } catch {
        return null
    }
}

/**
 * 用 heic-convert 把 HEIC/HEIF 转成 JPEG。
 *
 * @param input 原文件字节
 * @returns JPEG 字节
 */
async function convertHeic(input: Buffer): Promise<Buffer> {
    const converted = await loadHeicConvert()({
        buffer: input,
        format: 'JPEG',
        quality: 0.9,
    })
    return Buffer.isBuffer(converted) ? converted : Buffer.from(new Uint8Array(converted))
}

/** 已加载的 heic-convert。 */
let heicConvert: HeicConvert | undefined

/**
 * 懒加载 heic-convert，避免没有 HEIC 请求时加载解码器。
 *
 * @returns heic-convert 转换函数
 */
function loadHeicConvert(): HeicConvert {
    if (!heicConvert) {
        const require = createRequire(import.meta.url)
        heicConvert = require('heic-convert') as HeicConvert
    }
    return heicConvert
}

/** 需要转码的 MIME 集合，大小写不敏感。 */
const decodeMimeTypes = new Set(['image/heic', 'image/heif', 'image/tiff'])

/** 需要转码的扩展名：Chromium 不能直接解码 HEIC/TIFF/相机 RAW。 */
const decodeExtensions = new Set([
    'heic',
    'heif',
    'tif',
    'tiff',
    'cr2',
    'cr3',
    'nef',
    'arw',
    'dng',
    'raf',
    'orf',
    'rw2',
])

/** HEIC 系扩展名：这两个走 heic-convert，其余走 sharp。 */
const heicExtensions = new Set(['heic', 'heif'])

/** 转码结果缓存条目上限。 */
const cacheLimit = 12

/** 转码结果缓存总字节上限：96MB。 */
const cacheBytesLimit = 96 * 1024 * 1024

/** 缓存条目：文件名 + 大小 + 修改时间组成键，文件变化后自然失效。 */
const cache = new Map<string, Buffer>()

/** 缓存当前占用的字节数。 */
let cacheBytes = 0

/** 正在转码的请求，并发请求共享同一次解码。 */
const pending = new Map<string, Promise<Buffer | null>>()

/**
 * 判断文件是否需要转码为 JPEG 预览。
 *
 * Chromium 无法解码 HEIC/HEIF，协议层按 MIME 或扩展名识别，
 * 命中时懒加载 heic-convert 转码；其余格式直接按原文件返回。
 *
 * @param mime MIME，可带参数
 * @param filePath 文件真实路径
 * @returns 是否需要转成 JPEG 预览
 */
export function needsHeicPreview(mime: string, filePath: string): boolean {
    const normalized = (mime.split(';')[0] ?? '').trim().toLowerCase()
    if (decodeMimeTypes.has(normalized)) {
        return true
    }
    return decodeExtensions.has(extname(filePath).slice(1).toLowerCase())
}

/**
 * 把转码结果写入 LRU；超过条目或字节上限时淘汰最久未用的条目。
 *
 * @param key 缓存键
 * @param buffer JPEG 字节
 * @returns 无
 */
function store(key: string, buffer: Buffer): void {
    // 单张就超过总量上限时不缓存，避免把其余条目全部挤掉又立刻超限。
    if (buffer.length > cacheBytesLimit) {
        return
    }
    const cached = cache.get(key)
    if (cached) {
        cacheBytes -= cached.length
        cache.delete(key)
    }
    while (cache.size >= cacheLimit || cacheBytes + buffer.length > cacheBytesLimit) {
        const oldestKey = cache.keys().next().value
        if (oldestKey === undefined) {
            break
        }
        const oldest = cache.get(oldestKey)
        cache.delete(oldestKey)
        cacheBytes -= oldest?.length ?? 0
    }
    cache.set(key, buffer)
    cacheBytes += buffer.length
}

/**
 * 把需要转码的图片（HEIC / TIFF / 相机 RAW）转成 JPEG；命中缓存时复用并刷新新近度。
 *
 * HEIC 走 heic-convert，其余交给 sharp：两者都只在真正打开这类文件时才加载。
 *
 * @param filePath 文件绝对路径
 * @returns JPEG 字节；读取或转码失败时为 null
 */
export async function heicPreviewJpeg(filePath: string): Promise<Buffer | null> {
    let key: string
    try {
        const info = await stat(filePath)
        key = filePath + ':' + String(info.size) + ':' + String(Math.round(info.mtimeMs))
    } catch {
        return null
    }
    const cached = cache.get(key)
    if (cached) {
        cache.delete(key)
        cache.set(key, cached)
        return cached
    }
    const inflight = pending.get(key)
    if (inflight) {
        return inflight
    }
    const task = (async (): Promise<Buffer | null> => {
        try {
            const info = await stat(filePath)
            if (info.size > maxPreviewInputBytes) {
                mainLogger.warn('[heic] Preview input exceeds the size limit; rejected:', filePath)
                return null
            }
            const input = await readFile(filePath)
            const extension = extname(filePath).slice(1).toLowerCase()
            const buffer = heicExtensions.has(extension)
                ? await convertHeic(input)
                : await convertWithSharp(input)
            if (!buffer) {
                return null
            }
            store(key, buffer)
            return buffer
        } catch {
            // 损坏或不受支持的 HEIC 由调用方按 404 处理，不影响其它请求。
            return null
        } finally {
            pending.delete(key)
        }
    })()
    pending.set(key, task)
    return task
}
