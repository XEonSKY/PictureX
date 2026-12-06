import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { availableParallelism, cpus } from 'node:os'
import { delimiter, extname, join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import sharp from 'sharp'

/** 图像尺寸档位，限定为缩略图四档。 */
export type ThumbnailSize = 64 | 256 | 1024 | 2048 | 4096

/** 图像元数据。 */
export interface ImageMetadata {
    /** 宽，无法识别时为 0 */
    readonly width: number
    /** 高，无法识别时为 0 */
    readonly height: number
    /** EXIF 方向，缺省为 1 */
    readonly orientation: number
    /** 格式名，如 jpeg、png、heif */
    readonly format: string
}

/** 主色占位记录。 */
export interface SharpLqipRecord {
    /** 16px 缩略图 JPEG 的 base64 */
    readonly hash: string
    /** 主色，`#rrggbb` */
    readonly color: string
    /** 原始宽 */
    readonly width: number
    /** 原始高 */
    readonly height: number
}

/** heic-convert 转换参数。 */
interface HeicConvertOptions {
    /** 输入 HEIC 字节 */
    readonly buffer: Buffer
    /** 输出格式 */
    readonly format: 'JPEG' | 'PNG'
    /** 质量，0 到 1 */
    readonly quality?: number
}

/** heic-convert 转换函数。 */
type HeicConvert = (options: HeicConvertOptions) => Promise<Buffer | Uint8Array>

/** 抽帧超时毫秒。 */
const videoFrameTimeoutMs = 15_000

/** 单张图像允许解码的最大字节数：512MB，超过直接判失败，避免异常文件耗尽内存。 */
const maxDecodeBytes = 512 * 1024 * 1024

/** 是否已设置 sharp 并发上限，用于保证初始化幂等。 */
let sharpConcurrencyConfigured = false

/**
 * 计算 sharp（libvips）单次操作允许使用的线程数。
 *
 * 取可用核心数的三分之一并限制在 1 到 4 之间；`availableParallelism` 不可用时
 * 回退到 `cpus().length`。
 *
 * @returns 线程数，至少为 1
 */
function resolveSharpThreads(): number {
    const cores =
        typeof availableParallelism === 'function' ? availableParallelism() : cpus().length
    return Math.max(1, Math.min(4, Math.floor(cores / 3)))
}

/**
 * 集中设置 sharp（libvips）的并发线程上限，重复调用无副作用。
 *
 * 每个 libvips 操作默认吃满全部核心，多路并发相乘会造成 CPU 过订阅，
 * 渲染进程与图片协议请求被饿死，界面长时间无响应。此处把单操作线程数压到
 * 核心数的三分之一（上限 4），与调用方最多 2 路并发配合，总线程数不超过可用核心。
 *
 * @returns 实际生效的线程数
 */
function configureSharpConcurrency(): number {
    if (sharpConcurrencyConfigured) {
        return sharp.concurrency()
    }
    sharpConcurrencyConfigured = true
    const threads = resolveSharpThreads()
    sharp.concurrency(threads)
    return threads
}

// 模块加载时即完成一次初始化，后续所有 sharp 操作共用该上限。
configureSharpConcurrency()

/** 已加载的 heic-convert。 */
let heicConvert: HeicConvert | undefined

/**
 * 懒加载 heic-convert，避免无 HEIC 任务时加载解码器。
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
 * 把字节统一为 Buffer。
 *
 * @param value 字节或 Uint8Array
 * @returns Buffer
 */
function toBuffer(value: Buffer | Uint8Array): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

/**
 * 判断扩展名是否为 HEIC/HEIF。
 *
 * @param path 文件路径
 * @returns 是否为 HEIC 系列
 */
function isHeicPath(path: string): boolean {
    const ext = extname(path).slice(1).toLowerCase()
    return ext === 'heic' || ext === 'heif'
}

/**
 * 探测图像元数据。
 *
 * @param path 图像路径
 * @returns 宽、高、方向与格式
 * @throws {Error} sharp 无法读取图像时抛出
 */
export async function probeImageMetadata(path: string): Promise<ImageMetadata> {
    const metadata = await sharp(path).metadata()
    return {
        width: metadata.width ?? 0,
        height: metadata.height ?? 0,
        orientation: metadata.orientation ?? 1,
        format: metadata.format ?? 'unknown',
    }
}

/**
 * 用 heic-convert 把 HEIC/HEIF 转为 JPEG。
 *
 * @param path HEIC 路径
 * @returns JPEG 字节
 * @throws {Error} 读取或转换失败时抛出
 */
async function convertHeicToJpeg(path: string): Promise<Buffer> {
    const size = statSync(path).size
    if (size > maxDecodeBytes) {
        throw new Error('HEIC 文件超过解码上限')
    }
    const output = await loadHeicConvert()({
        buffer: await readFile(path),
        format: 'JPEG',
        quality: 0.9,
    })
    return toBuffer(output)
}

/**
 * 从路径或内存字节渲染 JPEG 缩略图。
 *
 * 大于等于 1024 的档位关闭色度抽样（4:4:4）：大屏缩略图会被放大查看，
 * 彩色边缘与文字在 4:2:0 下会渗出杂色，4:4:4 只增加少量体积却明显更清晰。
 *
 * @param input 文件路径或图像字节
 * @param size 尺寸档位
 * @param quality JPEG 质量
 * @returns JPEG 字节
 * @throws {Error} 渲染失败时抛出
 */
function renderThumbnailFrom(
    input: string | Buffer,
    size: ThumbnailSize,
    quality: number,
): Promise<Buffer> {
    const pipeline = sharp(input)
        .rotate()
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    return (
        size >= 1024
            ? pipeline.jpeg({ quality, chromaSubsampling: '4:4:4' })
            : pipeline.jpeg({ quality })
    ).toBuffer()
}

/**
 * 渲染缩略图；HEIC/HEIF 在 sharp 失败时用 heic-convert 兜底。
 *
 * @param path 图像路径
 * @param size 尺寸档位，64、256、1024、2048 或 4096
 * @param quality JPEG 质量，默认 80
 * @returns JPEG 字节
 * @throws {Error} sharp 与 heic-convert 均失败时抛出
 */
export async function renderThumbnail(
    source: string | Buffer,
    size: ThumbnailSize,
    quality = 80,
): Promise<Buffer> {
    if (typeof source === 'string' && statSync(source).size > maxDecodeBytes) {
        throw new Error('图像文件超过解码上限')
    }
    try {
        return await renderThumbnailFrom(source, size, quality)
    } catch (error) {
        if (typeof source !== 'string' || !isHeicPath(source)) {
            throw error
        }
        const jpeg = await convertHeicToJpeg(source)
        return renderThumbnailFrom(jpeg, size, quality)
    }
}

/**
 * 由 8×8 灰度原始像素计算 64 位平均值哈希。
 *
 * 逐像素与整块均值比较明暗，按位拼成 16 位小写十六进制。因为比较前已统一缩放到
 * 8×8，结果对输入图的分辨率不敏感，缩略图字节与原始图像可以复用同一核心。
 *
 * @param raw 8×8 灰度原始像素，共 64 字节
 * @returns 16 位小写十六进制哈希
 */
export function averageHashFromRaw(raw: Uint8Array): string {
    let sum = 0
    for (const value of raw) {
        sum += value
    }
    const average = sum / 64
    let hex = ''
    let nibble = 0
    let bitCount = 0
    for (const value of raw) {
        nibble = (nibble << 1) | (value > average ? 1 : 0)
        bitCount += 1
        if (bitCount === 4) {
            hex += nibble.toString(16)
            nibble = 0
            bitCount = 0
        }
    }
    return hex
}

/**
 * 计算 64 位平均值哈希（aHash）。
 *
 * 解码原图后交给 {@link averageHashFromRaw}；分析任务改用 256 档缩略图字节时
 * 走同一条核心，避免两套算法漂移。
 *
 * @param path 图像路径
 * @returns 16 位小写十六进制哈希
 * @throws {Error} sharp 无法读取图像时抛出
 */
export async function computeAverageHash(path: string): Promise<string> {
    const raw = await sharp(path).greyscale().resize(8, 8, { fit: 'fill' }).raw().toBuffer()
    return averageHashFromRaw(raw)
}

/**
 * 把通道值转为两位十六进制。
 *
 * @param value 0 到 255 的通道值
 * @returns 两位小写十六进制
 */
function channelHex(value: number): string {
    const clamped = Math.max(0, Math.min(255, Math.round(value)))
    return clamped.toString(16).padStart(2, '0')
}

/**
 * 从路径或内存字节生成 LQIP。
 *
 * @param input 文件路径或图像字节
 * @param width 原始宽
 * @param height 原始高
 * @returns LQIP 记录
 * @throws {Error} sharp 渲染或统计失败时抛出
 */
async function createLqipFrom(
    input: string | Buffer,
    width: number,
    height: number,
): Promise<SharpLqipRecord> {
    const preview = await sharp(input)
        .rotate()
        .resize(16, 16, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 70 })
        .toBuffer()
    // 主色从 16px 预览统计即可，避免对原图二次解码。
    const stats = await sharp(preview).stats()
    const dominant = stats.dominant
    return {
        hash: preview.toString('base64'),
        color: `#${channelHex(dominant.r)}${channelHex(dominant.g)}${channelHex(dominant.b)}`,
        width,
        height,
    }
}

/**
 * 生成 LQIP：16px JPEG base64 与 sharp 统计主色。
 *
 * @param path 图像路径
 * @param width 原始宽
 * @param height 原始高
 * @returns LQIP 记录，不写库
 * @throws {Error} sharp 渲染或统计失败时抛出
 */
export function createSharpLqip(
    input: string | Buffer,
    width: number,
    height: number,
): Promise<SharpLqipRecord> {
    return createLqipFrom(input, width, height)
}

/**
 * 用 ffmpeg 抽取视频首帧为 JPEG。
 *
 * @param path 视频路径
 * @param ffmpegPath ffmpeg 可执行文件路径
 * @returns JPEG 字节
 * @throws {Error} 抽帧失败、超时或无输出时抛出
 */
export function renderVideoFrame(path: string, ffmpegPath: string): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
        const child = spawn(
            ffmpegPath,
            [
                '-ss',
                '1',
                '-i',
                path,
                '-frames:v',
                '1',
                '-f',
                'image2pipe',
                '-vcodec',
                'mjpeg',
                'pipe:1',
            ],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        )
        const chunks: Buffer[] = []
        let stderr = ''
        let settled = false

        const finish = (error?: Error): void => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            if (error) {
                reject(error)
                return
            }
            if (chunks.length === 0) {
                reject(new Error('未获取到视频帧'))
                return
            }
            resolve(Buffer.concat(chunks))
        }

        const timer = setTimeout(() => {
            child.kill('SIGKILL')
            finish(new Error('抽帧超时'))
        }, videoFrameTimeoutMs)

        child.stdout?.on('data', (chunk: Buffer) => {
            chunks.push(chunk)
        })
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = `${stderr}${chunk.toString()}`.slice(-2000)
        })
        child.on('error', (error: Error) => {
            finish(error)
        })
        child.on('close', (code) => {
            if (code === 0) {
                finish()
                return
            }
            finish(new Error(stderr.trim() || `ffmpeg 退出码 ${String(code)}`))
        })
    })
}

/**
 * 解析默认 ffmpeg 路径。
 *
 * @returns ffmpeg 可执行文件路径
 */
export function resolveFfmpegPath(): string {
    const override = process.env['PX_FFMPEG_PATH']
    if (override !== undefined && override.trim() !== '') {
        return override.trim()
    }
    /*
     * 内置 ffmpeg-static 在部分环境里下载不完整，Windows 起进程会直接报 EFTYPE，
     * 连带视频探测、缩略图与转码全部失效。系统装了 ffmpeg 时优先用它。
     */
    return findOnPath('ffmpeg') ?? ffmpegStatic ?? 'ffmpeg'
}

/**
 * 在 PATH 里查找可执行文件。
 *
 * @param name 可执行文件名（不含扩展名）
 * @returns 绝对路径；未找到时为 null
 */
function findOnPath(name: string): string | null {
    const dirs = (process.env['PATH'] ?? '').split(delimiter)
    const file = process.platform === 'win32' ? `${name}.exe` : name
    for (const dir of dirs) {
        if (dir.trim() === '') {
            continue
        }
        const candidate = join(dir, file)
        try {
            if (statSync(candidate).isFile()) {
                return candidate
            }
        } catch {
            // 目录不可读或文件不存在：继续找下一个。
        }
    }
    return null
}
