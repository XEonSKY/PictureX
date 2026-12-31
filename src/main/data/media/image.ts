import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { availableParallelism, cpus } from 'node:os'
import type { ThumbnailTier } from '../../../renderer/contracts/thumbnail-sizes'

/**
 * sharp 是原生模块，静态导入会拖慢引擎/主进程启动。
 *
 * 首次真正需要编解码时再加载；并发调用共享同一个模块 Promise。
 */
let sharpModule: Promise<(typeof import('sharp'))['default']> | null = null

/**
 * 按需加载 sharp。
 *
 * 其他媒体模块（分析、写入、导出）也应通过这里取 sharp，
 * 避免各自静态导入把原生模块拉回启动路径。
 *
 * @returns sharp 默认导出
 */
export async function loadSharp(): Promise<(typeof import('sharp'))['default']> {
    sharpModule ??= import('sharp').then((module) => module.default)
    const sharp = await sharpModule
    // 首次加载后立刻收紧线程上限，后续所有 sharp 操作共用同一个设置。
    configureSharpConcurrency(sharp)
    return sharp
}

/** sharp 工厂函数类型。 */
type SharpFactory = (typeof import('sharp'))['default']

/** sharp 元数据结果类型。 */
export type SharpMetadata = Awaited<ReturnType<ReturnType<SharpFactory>['metadata']>>

/** 图像尺寸档位，限定为中图与大图两档。 */
export type ThumbnailSize = ThumbnailTier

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

/** 抽帧超时毫秒。 */
const videoFrameTimeoutMs = 15_000

/** 单张图像允许解码的最大字节数：512MB，超过直接判失败，避免异常文件耗尽内存。 */
const maxDecodeBytes = 512 * 1024 * 1024

/** 缩略图源图最大总像素：64MP，避免小文件解压炸弹在解码阶段耗尽内存。 */
const maxThumbnailInputPixels = 64_000_000

/** 缩略图源图最大单边尺寸：超长截图/全景超过后拒绝生成缩略图。 */
const maxThumbnailInputDimension = 32_768

/** 单次缩略图解码的内存预算：256MB（按宽高、通道与位深估算）。 */
const maxThumbnailDecodeBytes = 256 * 1024 * 1024

/**
 * 解码前检查源图元数据是否超过缩略图安全上限。
 *
 * @param width 源图宽（像素）
 * @param height 源图高（像素）
 * @param hasAlpha 是否带 alpha 通道
 * @param depth 像素位深描述（sharp metadata.depth）
 * @returns 无
 * @throws {Error} 超过像素、单边或内存预算时抛出
 */
function assertThumbnailInputWithinLimits(
    width: number,
    height: number,
    hasAlpha: boolean | undefined,
    depth: string | undefined,
): void {
    if (width <= 0 || height <= 0) {
        return
    }
    const pixels = width * height
    if (
        pixels > maxThumbnailInputPixels ||
        width > maxThumbnailInputDimension ||
        height > maxThumbnailInputDimension
    ) {
        throw new Error('图像尺寸超过缩略图安全上限，已跳过')
    }
    const bytesPerSample = depth === 'ushort' ? 2 : depth === 'float' ? 4 : 1
    const channels = hasAlpha === true ? 4 : 3
    if (pixels * bytesPerSample * channels > maxThumbnailDecodeBytes) {
        throw new Error('图像解码内存超过缩略图安全上限，已跳过')
    }
}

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
 * @param sharp 已加载的 sharp 模块
 * @returns 实际生效的线程数
 */
function configureSharpConcurrency(sharp: (typeof import('sharp'))['default']): number {
    if (sharpConcurrencyConfigured) {
        return sharp.concurrency()
    }
    sharpConcurrencyConfigured = true
    const threads = resolveSharpThreads()
    sharp.concurrency(threads)
    return threads
}

/**
 * 探测图像元数据。
 *
 * @param path 图像路径
 * @returns 宽、高、方向与格式
 * @throws {Error} sharp 无法读取图像时抛出
 */
export async function probeImageMetadata(path: string): Promise<ImageMetadata> {
    const sharp = await loadSharp()
    const metadata = await sharp(path).metadata()
    return {
        width: metadata.width ?? 0,
        height: metadata.height ?? 0,
        orientation: metadata.orientation ?? 1,
        format: metadata.format ?? 'unknown',
    }
}

/**
 * 从路径或内存字节渲染 WebP 缩略图。
 *
 * 统一 WebP：协议与渲染层只需处理一种图片格式；编码固定 effort 0，
 * 让缩略图生成优先速度（体积比默认 effort 略大），其余默认约 75 或调用方传入的质量。
 *
 * @param input 文件路径或图像字节
 * @param size 尺寸档位
 * @param quality WebP 质量
 * @returns WebP 字节
 * @throws {Error} 渲染失败时抛出
 */
async function renderThumbnailFrom(
    input: string | Buffer,
    size: ThumbnailSize,
    quality: number,
): Promise<{ data: Buffer; metadata: ImageMetadata }> {
    const sharp = await loadSharp()
    const pipeline = sharp(input, {
        limitInputPixels: maxThumbnailInputPixels,
        sequentialRead: true,
    })
    const metadata = await pipeline.metadata()
    assertThumbnailInputWithinLimits(
        metadata.width ?? 0,
        metadata.height ?? 0,
        metadata.hasAlpha,
        metadata.depth,
    )
    const data = await pipeline
        .rotate()
        .resize(size, size, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality, effort: 0 })
        .toBuffer()
    return {
        data,
        metadata: {
            width: metadata.width ?? 0,
            height: metadata.height ?? 0,
            orientation: metadata.orientation ?? 1,
            format: metadata.format ?? 'unknown',
        },
    }
}

/**
 * 一次打开同时探测元数据并渲染缩略图。
 *
 * 分析链路原先先 `probeImageMetadata` 再 `renderThumbnail`，同一个文件被 sharp 打开两次。
 * 这里在同一条 sharp pipeline 上先取元数据再输出目标档位，避免重复 open/解析头。
 *
 * @param source 图像路径或字节
 * @param size 尺寸档位
 * @param quality WebP 质量
 * @returns 缩略图字节与源图元数据
 * @throws {Error} 超过解码上限或 sharp 处理失败时抛出
 */
export async function renderThumbnailWithMetadata(
    source: string | Buffer,
    size: ThumbnailSize,
    quality = 75,
): Promise<{ data: Buffer; metadata: ImageMetadata }> {
    if (typeof source === 'string' && statSync(source).size > maxDecodeBytes) {
        throw new Error('图像文件超过解码上限')
    }
    return renderThumbnailFrom(source, size, quality)
}

/**
 * 渲染缩略图。
 *
 * 打包版 sharp（libvips）已内置 libheif，HEIC/HEIF 直接解码，不再走 heic-convert 兜底链。
 *
 * @param source 图像路径或字节
 * @param size 尺寸档位，540 或 1200
 * @param quality WebP 质量，默认 75
 * @returns WebP 字节
 * @throws {Error} sharp 解码失败时抛出
 */
export async function renderThumbnail(
    source: string | Buffer,
    size: ThumbnailSize,
    quality = 75,
): Promise<Buffer> {
    return (await renderThumbnailWithMetadata(source, size, quality)).data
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
 * 解码原图后交给 {@link averageHashFromRaw}；分析任务改用大档缩略图字节时
 * 走同一条核心，避免两套算法漂移。
 *
 * @param path 图像路径
 * @returns 16 位小写十六进制哈希
 * @throws {Error} sharp 无法读取图像时抛出
 */
export async function computeAverageHash(path: string): Promise<string> {
    const sharp = await loadSharp()
    const raw = await sharp(path).greyscale().resize(8, 8, { fit: 'fill' }).raw().toBuffer()
    return averageHashFromRaw(raw)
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
