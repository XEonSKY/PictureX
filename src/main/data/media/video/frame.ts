import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '../../../../renderer/contracts'
import { resolveFfmpegPath } from '../ffmpeg'
import { probeVideoPackEntry, putVideoPackEntry, videoPackPath } from './cache'

/** 抽帧缓存目录（位于数据目录 cache/video 下）。 */
const FRAME_CACHE_DIR = 'video'

/** 时间点取整粒度（毫秒）：鼠标移动产生的密集时间点合并到同一档，避免写满磁盘。 */
const FRAME_BUCKET_MS = 500

/** 同时运行的 ffmpeg 进程上限。 */
const MAX_CONCURRENT = 2

/** 单次抽帧的最长等待时间，避免损坏视频把请求挂死。 */
const FRAME_TIMEOUT_MS = 20_000

/** ffmpeg 执行器；测试可注入替身，避免依赖真实二进制。 */
type FrameRunner = (args: readonly string[]) => Promise<void>

/** 抽帧请求。 */
export interface VideoFrameRequest {
    /** 数据目录，缓存写入其下的 cache/video-frame */
    readonly dataDir: string
    /** 视频文件绝对路径 */
    readonly sourcePath: string
    /** 源文件内容哈希，缺省时按路径与大小推导 */
    readonly sha256: string | null
    /** 视频时长毫秒，0 表示未知 */
    readonly durationMs: number
    /** 抽帧时间点毫秒 */
    readonly timeMs: number
    /** 输出宽度（高度按比例） */
    readonly width: number
    /** ffmpeg 路径，省略时用内置二进制 */
    readonly ffmpegPath?: string
    /** 注入执行器 */
    readonly runFfmpeg?: FrameRunner
    /** 取消信号：中止后杀掉 ffmpeg 并释放并发槽 */
    readonly signal?: AbortSignal
}

/** 每个缓存键对应的在途任务，同一时间点只跑一次 ffmpeg。 */
const inFlight = new Map<string, Promise<string>>()

/** 入口级共享抽帧任务：多个调用方共享一次 ffmpeg，按未取消的调用方引用计数决定是否终止。 */
interface PendingFrame {
    /** 共享抽帧结果 */
    promise: Promise<string>
    /** 内部取消句柄：仅在全部调用方都取消时触发 */
    readonly controller: AbortController
    /** 仍在等待的调用方数量 */
    active: number
}

/** 入口级在途请求去重：在异步 stat 之前按来源与档位合并并发调用。 */
const pendingFrames = new Map<string, PendingFrame>()

/**
 * 让单个调用方等待共享任务，同时把自己的取消与共享任务解耦。
 *
 * 任一调用方取消只结束自己的等待；只有最后一个未取消的调用方也取消时才真正中止 ffmpeg。
 *
 * @param entry 共享任务
 * @param signal 当前调用方的取消信号
 * @returns 抽帧缓存路径
 */
function awaitSharedFrame(entry: PendingFrame, signal?: AbortSignal): Promise<string> {
    if (!signal) {
        return entry.promise
    }
    if (signal.aborted) {
        entry.active = Math.max(0, entry.active - 1)
        if (entry.active === 0) {
            entry.controller.abort()
        }
        return Promise.reject(new AppError('UNAVAILABLE', '抽帧已取消'))
    }
    return new Promise<string>((resolve, reject) => {
        let settled = false
        const finish = (aborted: boolean, value?: string, error?: unknown): void => {
            if (settled) {
                return
            }
            settled = true
            signal.removeEventListener('abort', onAbort)
            entry.active = Math.max(0, entry.active - 1)
            if (aborted) {
                if (entry.active === 0) {
                    entry.controller.abort()
                }
                reject(new AppError('UNAVAILABLE', '抽帧已取消'))
                return
            }
            if (error !== undefined) {
                reject(error)
                return
            }
            resolve(value as string)
        }
        const onAbort = (): void => finish(true)
        signal.addEventListener('abort', onAbort, { once: true })
        entry.promise.then(
            (value) => finish(false, value),
            (error: unknown) => finish(false, undefined, error),
        )
    })
}

/** 正在运行的 ffmpeg 数量。 */
let active = 0

/** 等待空位的排队者；取消时从队列移除并拒绝。 */
const waiting: Array<{ grant: () => void }> = []

/**
 * 把时间点对齐到缓存档位。
 *
 * @param timeMs 时间点毫秒
 * @returns 对齐后的时间点，永远不会小于 0
 */
export function bucketFrameTime(timeMs: number): number {
    return Math.max(0, Math.round(timeMs / FRAME_BUCKET_MS) * FRAME_BUCKET_MS)
}

/**
 * 计算抽帧 pack 路径。
 *
 * @param dataDir 数据目录
 * @param contentHash 内容哈希
 * @param width 输出宽度
 * @param timeMs 时间点毫秒
 * @returns 缓存文件绝对路径
 */
/** 公开接口。 @public */
export function videoFrameCachePath(
    dataDir: string,
    _contentHash: string,
    _width: number,
    _timeMs: number,
): string {
    return videoPackPath(dataDir, 'frame')
}

/**
 * 计算抽帧缓存键（同时用于 pxcache 协议的 `video/frame/...` 路径）。
 *
 * @param contentHash 内容哈希
 * @param width 输出宽度
 * @param timeMs 时间点毫秒
 * @returns 缓存键
 */
export function videoFrameCacheKey(contentHash: string, width: number, timeMs: number): string {
    return `video/frame/${contentHash}/${String(width)}/${String(bucketFrameTime(timeMs))}`
}

/**
 * 获取一个 ffmpeg 并发空位。
 *
 * @returns 空位释放函数
 */
async function acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
        throw new AppError('UNAVAILABLE', '抽帧已取消')
    }
    if (active < MAX_CONCURRENT) {
        active += 1
        return release
    }
    await new Promise<void>((resolve, reject) => {
        const waiter = {
            grant: () => {
                signal?.removeEventListener('abort', onAbort)
                active += 1
                resolve()
            },
        }
        const onAbort = (): void => {
            const index = waiting.indexOf(waiter)
            if (index >= 0) {
                waiting.splice(index, 1)
            }
            reject(new AppError('UNAVAILABLE', '抽帧已取消'))
        }
        waiting.push(waiter)
        signal?.addEventListener('abort', onAbort, { once: true })
    })
    return release
}

/**
 * 释放并发空位并唤醒排队者。
 *
 * @returns 无
 */
function release(): void {
    const next = waiting.shift()
    if (next) {
        // 直接把槽位移交给下一个等待者（计数不变）。
        next.grant()
        return
    }
    active = Math.max(0, active - 1)
}

/**
 * 调用 ffmpeg 抽一帧；非 0 退出码视为失败。
 *
 * @param args 参数列表
 * @param ffmpegPath ffmpeg 路径
 * @returns 无
 * @throws {Error} ffmpeg 缺失、超时或返回非 0 时抛出
 */
function runDefault(
    args: readonly string[],
    ffmpegPath: string,
    signal?: AbortSignal,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('抽帧已取消'))
            return
        }
        const child = spawn(ffmpegPath, [...args], {
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        let settled = false

        /**
         * 结束本次执行。
         *
         * @param error 失败原因
         * @returns 无
         */
        const finish = (error?: Error): void => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            if (error) {
                reject(error)
                return
            }
            resolve()
        }

        const timer = setTimeout(() => {
            child.kill('SIGKILL')
            finish(new Error('抽帧超时'))
        }, FRAME_TIMEOUT_MS)
        const onAbort = (): void => {
            child.kill('SIGKILL')
            finish(new Error('抽帧已取消'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })

        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = `${stderr}${chunk.toString()}`.slice(-4_000)
        })
        child.on('error', (error: Error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                finish(new Error('未找到 ffmpeg，无法生成视频预览帧'))
                return
            }
            finish(error)
        })
        child.on('close', (code) => {
            if (code === 0) {
                finish()
                return
            }
            finish(new Error(stderr.trim().split(/\r?\n/).pop() || `ffmpeg 退出码 ${String(code)}`))
        })
    })
}

/**
 * 构造首选的抽帧参数：先快速定位（`-ss` 在 `-i` 前）。
 *
 * @param request 抽帧请求
 * @param seconds 秒级时间点
 * @param output 输出文件
 * @returns 参数列表
 */
function seekArgs(request: VideoFrameRequest, seconds: number, output: string): string[] {
    return [
        '-hide_banner',
        '-nostdin',
        '-y',
        '-ss',
        seconds.toFixed(3),
        '-i',
        request.sourcePath,
        '-frames:v',
        '1',
        '-vf',
        `scale=${String(request.width)}:-2`,
        '-q:v',
        '4',
        '-f',
        'image2',
        output,
    ]
}

/**
 * 构造兜底参数：全解码后用 `select` 取第一个不早于目标时间的帧。
 *
 * 部分容器在被 `-ss` 直接跳转时不返回关键帧，第二次尝试改为顺序解码。
 *
 * @param request 抽帧请求
 * @param seconds 秒级时间点
 * @param output 输出文件
 * @returns 参数列表
 */
function selectArgs(request: VideoFrameRequest, seconds: number, output: string): string[] {
    return [
        '-hide_banner',
        '-nostdin',
        '-y',
        '-i',
        request.sourcePath,
        '-vf',
        `select='gte(t\\,${seconds.toFixed(3)})',scale=${String(request.width)}:-2`,
        '-frames:v',
        '1',
        '-vsync',
        'vfr',
        '-q:v',
        '4',
        '-f',
        'image2',
        output,
    ]
}

/**
 * 生成视频某一时间点的预览帧，命中缓存时直接复用。
 *
 * 同一 `哈希+宽度+档位` 的并发请求共用一个 Promise，进程内最多同时跑两个 ffmpeg；
 * 抽帧失败只影响本次请求，不会让引擎崩溃。
 *
 * @param request 抽帧请求
 * @returns 缓存文件绝对路径
 * @throws {AppError} 源文件不存在或抽帧失败时抛出
 */
export async function renderVideoFrame(request: VideoFrameRequest): Promise<string> {
    if (request.signal?.aborted) {
        throw new AppError('UNAVAILABLE', '抽帧已取消')
    }
    const bucket = bucketFrameTime(
        request.durationMs > 0
            ? Math.min(request.timeMs, request.durationMs)
            : Math.max(0, request.timeMs),
    )
    const entryKey = `${request.dataDir}|${request.sourcePath}|${String(request.width)}|${String(bucket)}|${request.sha256 ?? ''}`
    const existing = pendingFrames.get(entryKey)
    if (existing) {
        existing.active += 1
        return awaitSharedFrame(existing, request.signal)
    }
    const controller = new AbortController()
    const entry: PendingFrame = { promise: Promise.resolve(''), controller, active: 1 }
    // 共享任务使用内部取消信号，调用方各自取消时不会影响其它等待者。
    const internalRequest: VideoFrameRequest = { ...request, signal: controller.signal }
    entry.promise = renderVideoFrameInternal(internalRequest, bucket).finally(() => {
        if (pendingFrames.get(entryKey) === entry) {
            pendingFrames.delete(entryKey)
        }
    })
    pendingFrames.set(entryKey, entry)
    return awaitSharedFrame(entry, request.signal)
}

/**
 * 抽帧实现：完成内容哈希与缓存判定后调用 ffmpeg。
 *
 * @param request 抽帧请求
 * @param bucket 已对齐的时间点
 * @returns 缓存文件绝对路径
 */
async function renderVideoFrameInternal(
    request: VideoFrameRequest,
    bucket: number,
): Promise<string> {
    if (request.signal?.aborted) {
        throw new AppError('UNAVAILABLE', '抽帧已取消')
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
    const key = `${contentHash}-${String(request.width)}-${String(bucket)}`
    const cached = inFlight.get(key)
    if (cached) {
        return cached
    }
    const paramKey = `${String(request.width)}:${String(bucket)}`
    if (probeVideoPackEntry(request.dataDir, 'frame', contentHash, paramKey)) {
        return videoFrameCacheKey(contentHash, request.width, bucket)
    }
    const task = produce(request, bucket, contentHash, paramKey).finally(() => {
        inFlight.delete(key)
    })
    inFlight.set(key, task)
    return task
}

/**
 * 真正执行抽帧并落盘。
 *
 * @param request 抽帧请求
 * @param bucket 对齐后的时间点
 * @param target 目标缓存路径
 * @returns 目标缓存路径
 * @throws {AppError} 两次尝试都失败时抛出 `UNAVAILABLE`
 */
async function produce(
    request: VideoFrameRequest,
    bucket: number,
    contentHash: string,
    paramKey: string,
): Promise<string> {
    await mkdir(join(request.dataDir, 'cache', FRAME_CACHE_DIR), { recursive: true })
    const temporary = join(
        request.dataDir,
        'cache',
        'video',
        `${contentHash}-${paramKey.replace(':', '-')}.${randomBytes(4).toString('hex')}.tmp.jpg`,
    )
    const ffmpegPath = request.ffmpegPath ?? resolveFfmpegPath()
    const run: FrameRunner =
        request.runFfmpeg ?? ((args) => runDefault(args, ffmpegPath, request.signal))
    const seconds = bucket / 1000
    const releaseSlot = await acquire(request.signal)
    try {
        if (request.signal?.aborted) {
            throw new AppError('UNAVAILABLE', '抽帧已取消')
        }
        try {
            await run(seekArgs(request, seconds, temporary))
        } catch {
            await rm(temporary, { force: true })
            if (request.signal?.aborted) {
                throw new AppError('UNAVAILABLE', '抽帧已取消')
            }
            try {
                await run(selectArgs(request, seconds, temporary))
            } catch (error) {
                await rm(temporary, { force: true })
                throw new AppError(
                    'UNAVAILABLE',
                    error instanceof Error && error.message
                        ? `抽帧失败：${error.message}`
                        : '抽帧失败',
                )
            }
        }
        if (request.signal?.aborted) {
            throw new AppError('UNAVAILABLE', '抽帧已取消')
        }
        const produced = await stat(temporary).then(
            () => true,
            () => false,
        )
        if (!produced) {
            throw new AppError('UNAVAILABLE', '抽帧失败：ffmpeg 未输出文件')
        }
        const bytes = await readFile(temporary)
        await putVideoPackEntry(
            request.dataDir,
            'frame',
            contentHash,
            paramKey,
            bytes,
            request.width,
            Math.max(2, Math.round((request.width * 9) / 16)),
        )
        await rm(temporary, { force: true })
        return videoFrameCacheKey(contentHash, request.width, bucket)
    } finally {
        releaseSlot()
    }
}
