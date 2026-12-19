/**
 * HEIC / TIFF / 相机 RAW → JPEG 的核心解码逻辑。
 *
 * 被两处复用：解码子进程（`decode-worker`）与主进程内联兜底（worker 不可用时）。抽成单一份，
 * 避免主进程与 worker 各写一套转码规则导致漂移与重复。sharp / heic-convert 均在函数内按需加载，
 * 未打开这类文件时不进启动路径。
 */
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname } from 'node:path'

/** 解码输入上限：单文件超过此字节数直接拒绝，避免整文件读进进程内存。 */
const maxPreviewInputBytes = 512 * 1024 * 1024

/** HEIC 系扩展名走 heic-convert，其余（TIFF/RAW）走 sharp。 */
const heicExtensions = new Set(['heic', 'heif'])

/** heic-convert 转换参数。 */
interface HeicConvertOptions {
    readonly buffer: Buffer
    readonly format: 'JPEG'
    readonly quality?: number
}

/** heic-convert 转换函数。 */
type HeicConvert = (options: HeicConvertOptions) => Promise<ArrayBuffer | Uint8Array>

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

/**
 * 用 heic-convert 把 HEIC/HEIF 字节转成 JPEG。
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

/**
 * 用 sharp 把 TIFF/RAW 字节转成 JPEG。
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
 * 读取并解码一个 HEIC/TIFF/RAW 文件为 JPEG。
 *
 * @param filePath 文件绝对路径
 * @returns JPEG 字节；超限、读取失败或解码失败时为 null
 */
export async function decodeHeicPreviewFile(filePath: string): Promise<Buffer | null> {
    try {
        const info = await stat(filePath)
        if (info.size > maxPreviewInputBytes) {
            return null
        }
        const input = await readFile(filePath)
        const extension = extname(filePath).slice(1).toLowerCase()
        return heicExtensions.has(extension)
            ? await convertHeic(input)
            : await convertWithSharp(input)
    } catch {
        return null
    }
}
