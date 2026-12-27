import { extname } from 'node:path'
import { stat } from 'node:fs/promises'
import { decodeHeicPreviewFile } from './heic-decode-core'
import { decodeWorkerPool } from './decode-pool'
import { mainLogger } from '../util/logger'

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

/** 正在转码的请求，并发请求共享同一次解码（只合并在途，不做结果缓存，交给 Chromium 磁盘缓存）。 */
const pending = new Map<string, Promise<Buffer | null>>()

/**
 * 判断文件是否需要转码为 JPEG 预览。
 *
 * Chromium 无法解码 HEIC/HEIF/TIFF/RAW，协议层按 MIME 或扩展名识别；其余格式直接按原文件返回。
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
 * 把需要转码的图片（HEIC / TIFF / 相机 RAW）转成 JPEG。
 *
 * 正常走解码子进程池（大文件读入与原生解码移出主进程，崩溃自愈）；worker 不可用时退回主线程内联。
 * 同一文件的并发请求合并为一次；不再保留主进程结果 LRU——预览地址带签名且稳定，重复请求由
 * Chromium 的 HTTP 缓存吸收。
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
    const inflight = pending.get(key)
    if (inflight) {
        return inflight
    }
    const task = (async (): Promise<Buffer | null> => {
        if (decodeWorkerPool.available) {
            const decoded = await decodeWorkerPool.decode(filePath)
            if (decoded !== null) {
                return decoded
            }
            // worker 可能因缺失依赖、原生崩溃或超时返回 null；解码是只读操作，
            // 主线程兜底避免单个坏 worker 让所有 HEIC/TIFF/RAW 预览永久 404。
            mainLogger.warn('[heic] worker decode unavailable, falling back inline', { filePath })
            return decodeHeicPreviewFile(filePath)
        }
        return decodeHeicPreviewFile(filePath)
    })().finally(() => {
        pending.delete(key)
    })
    pending.set(key, task)
    return task
}
