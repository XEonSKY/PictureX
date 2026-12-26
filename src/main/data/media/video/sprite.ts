import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '../../../../renderer/contracts'
import { renderVideoFrame } from './frame'
import { probeVideoPackEntry, putVideoPackEntry, readVideoPackEntry, videoPackPath } from './cache'

/** 时间轴雪碧图缓存目录（位于数据目录 cache 下，可由 pxfile 签名协议读取）。 */
const SPRITE_CACHE_DIR = 'video'

/** 默认单帧宽度（像素）。 */
const spriteTileWidth = 160

/** 默认帧数。 */
const spriteFrameCount = 24

/** 默认列数（24 帧排成 6×4）。 */
const spriteColumns = 6

/** 请求参数。 */
export interface VideoSpriteRequest {
    /** 数据目录，缓存写入其下的 cache/video-sprite */
    readonly dataDir: string
    /** 视频文件绝对路径 */
    readonly sourcePath: string
    /** 源文件内容哈希；缺省时按路径、大小与修改时间推导 */
    readonly sha256: string | null
    /** 视频时长毫秒；未知时按 1 秒占位 */
    readonly durationMs: number
    /** 单帧宽度；默认 160 */
    readonly tileWidth?: number
    /** 帧数；默认 24 */
    readonly frameCount?: number
    /** 列数；默认 6 */
    readonly columns?: number
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 抽帧实现；默认生产 renderVideoFrame，测试可注入替身 */
    readonly renderFrame?: typeof renderVideoFrame
}

/** 时间轴雪碧图元数据。 */
export interface VideoSprite {
    /** 缓存文件绝对路径 */
    readonly path: string
    /** 单帧宽度（像素） */
    readonly frameWidth: number
    /** 单帧高度（像素） */
    readonly frameHeight: number
    /** 列数 */
    readonly columns: number
    /** 行数 */
    readonly rows: number
    /** 帧数 */
    readonly frameCount: number
    /** 相邻两帧在时间轴上的间隔毫秒 */
    readonly intervalMs: number
    /** 视频时长毫秒（生成时使用的值） */
    readonly durationMs: number
}

/** 每个缓存键的在途任务，避免重复生成。 */
const inFlight = new Map<string, Promise<VideoSprite>>()

/**
 * 计算时间轴雪碧图缓存路径。
 *
 * @param dataDir 数据目录
 * @param contentHash 内容哈希
 * @param tileWidth 单帧宽度
 * @param frameCount 帧数
 * @returns 缓存文件绝对路径
 */
/** 公开接口。 @public */
export function videoSpriteCachePath(
    dataDir: string,
    _contentHash: string,
    _tileWidth: number,
    _frameCount: number,
): string {
    return videoPackPath(dataDir, 'sprite')
}

/**
 * 计算雪碧图缓存键。
 *
 * @param contentHash 内容哈希
 * @param tileWidth 单帧宽度
 * @param frameCount 帧数
 * @returns 缓存键
 */
export function videoSpriteCacheKey(
    contentHash: string,
    tileWidth: number,
    frameCount: number,
): string {
    return `video/sprite/${contentHash}/${String(tileWidth)}/${String(frameCount)}`
}

/**
 * 生成或复用视频时间轴雪碧图。
 *
 * 按时间轴均匀抽取 `frameCount` 帧（复用带快速定位的抽帧缓存），再用 sharp 拼成
 * 「列数 × 行数」的单张 JPEG。同键并发请求复用同一 Promise；任何一帧失败都整体失败，
 * 渲染层回退为逐帧悬停预览。
 *
 * @param request 请求参数
 * @returns 雪碧图元数据
 * @throws {AppError} 源文件不存在或生成失败时抛出
 */
export async function getVideoSprite(request: VideoSpriteRequest): Promise<VideoSprite> {
    if (request.signal?.aborted) {
        throw new AppError('UNAVAILABLE', '时间轴雪碧图生成已取消')
    }
    const info = await stat(request.sourcePath).catch(() => null)
    if (info === null) {
        throw new AppError('NOT_FOUND', '视频文件不存在')
    }
    const contentHash =
        request.sha256 && request.sha256.length > 0
            ? request.sha256
            : createHash('sha256')
                  .update(`${request.sourcePath}:${String(info.size)}:${String(info.mtimeMs)}`)
                  .digest('hex')
    const tileWidth = Math.max(16, Math.round(request.tileWidth ?? spriteTileWidth))
    const frameCount = Math.max(1, Math.round(request.frameCount ?? spriteFrameCount))
    const columns = Math.max(1, Math.min(frameCount, Math.round(request.columns ?? spriteColumns)))
    const rows = Math.ceil(frameCount / columns)
    const key = `${contentHash}-${String(tileWidth)}-${String(frameCount)}`
    const existing = inFlight.get(key)
    if (existing) {
        return existing
    }
    const paramKey = `${String(tileWidth)}:${String(frameCount)}`
    const cacheKey = videoSpriteCacheKey(contentHash, tileWidth, frameCount)
    const task = (async (): Promise<VideoSprite> => {
        const durationMs = request.durationMs > 0 ? request.durationMs : 1000
        const cached = probeVideoPackEntry(request.dataDir, 'sprite', contentHash, paramKey)
        if (!cached) {
            return produceSprite(
                request,
                contentHash,
                paramKey,
                cacheKey,
                tileWidth,
                frameCount,
                columns,
                rows,
                durationMs,
            )
        }
        return {
            path: cacheKey,
            frameWidth: Math.round(cached.width / columns),
            frameHeight: Math.round(cached.height / rows),
            columns,
            rows,
            frameCount,
            intervalMs: Math.floor(durationMs / frameCount),
            durationMs,
        }
    })().finally(() => {
        inFlight.delete(key)
    })
    inFlight.set(key, task)
    return task
}

/**
 * 真正执行抽帧与拼图并原子落盘。
 *
 * @param request 请求参数
 * @param target 目标缓存路径
 * @param tileWidth 单帧宽度
 * @param frameCount 帧数
 * @param columns 列数
 * @param rows 行数
 * @param durationMs 视频时长
 * @param contentHash 内容哈希
 * @returns 雪碧图元数据
 */
async function produceSprite(
    request: VideoSpriteRequest,
    contentHash: string,
    paramKey: string,
    cacheKey: string,
    tileWidth: number,
    frameCount: number,
    columns: number,
    rows: number,
    durationMs: number,
): Promise<VideoSprite> {
    await mkdir(join(request.dataDir, 'cache', SPRITE_CACHE_DIR), { recursive: true })
    const temporary = join(
        request.dataDir,
        'cache',
        SPRITE_CACHE_DIR,
        `${contentHash}-${paramKey.replace(':', '-')}.${randomBytes(4).toString('hex')}.tmp.jpg`,
    )
    const renderFrame = request.renderFrame ?? renderVideoFrame
    const isAborted = (): boolean => request.signal?.aborted === true
    try {
        if (isAborted()) {
            throw new AppError('UNAVAILABLE', '时间轴雪碧图生成已取消')
        }
        const sampleTimes = Array.from({ length: frameCount }, (_unused, index) =>
            Math.min(durationMs - 1, Math.floor(((index + 0.5) * durationMs) / frameCount)),
        )
        const frames = await Promise.all(
            sampleTimes.map((timeMs) =>
                renderFrame({
                    dataDir: request.dataDir,
                    sourcePath: request.sourcePath,
                    sha256: contentHash,
                    durationMs,
                    timeMs,
                    width: tileWidth,
                    signal: request.signal,
                }),
            ),
        )
        if (isAborted()) {
            throw new AppError('UNAVAILABLE', '时间轴雪碧图生成已取消')
        }
        const { default: sharp } = await import('sharp')
        const frameBuffers: Buffer[] = []
        for (const frame of frames) {
            if (frame.startsWith('video/frame/')) {
                const parts = frame.split('/')
                const bytes = await readVideoPackEntry(
                    request.dataDir,
                    'frame',
                    parts[2] ?? '',
                    `${parts[3] ?? ''}:${parts[4] ?? ''}`,
                )
                if (bytes) {
                    frameBuffers.push(bytes)
                    continue
                }
            }
            frameBuffers.push(await readFile(frame))
        }
        const firstMeta = await sharp(frameBuffers[0] as Buffer).metadata()
        const frameWidth = firstMeta.width ?? tileWidth
        const frameHeight = firstMeta.height ?? Math.max(2, Math.round((tileWidth * 9) / 16))
        const composites = frameBuffers.map((buffer, index) => ({
            input: buffer,
            left: (index % columns) * frameWidth,
            top: Math.floor(index / columns) * frameHeight,
        }))
        await sharp({
            create: {
                width: frameWidth * columns,
                height: frameHeight * rows,
                channels: 3,
                background: { r: 18, g: 18, b: 20 },
            },
        })
            .composite(composites)
            .jpeg({ quality: 72 })
            .toFile(temporary)
        const bytes = await readFile(temporary)
        await putVideoPackEntry(
            request.dataDir,
            'sprite',
            contentHash,
            paramKey,
            bytes,
            frameWidth * columns,
            frameHeight * rows,
        )
        await rm(temporary, { force: true })
        return {
            path: cacheKey,
            frameWidth,
            frameHeight,
            columns,
            rows,
            frameCount,
            intervalMs: Math.floor(durationMs / frameCount),
            durationMs,
        }
    } catch (error) {
        await rm(temporary, { force: true })
        if (error instanceof AppError) {
            throw error
        }
        throw new AppError(
            'UNAVAILABLE',
            error instanceof Error && error.message
                ? `时间轴雪碧图生成失败：${error.message}`
                : '时间轴雪碧图生成失败',
        )
    }
}
