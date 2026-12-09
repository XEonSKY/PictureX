import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { softwareEncoder, type VideoEncoderChoice } from './encoders'
import { buildTranscodeArgs } from './fingerprint'
import { parseFfmpegProgressChunk, progressRatio } from './progress'

/** 转码任务对外可见状态。 */
export interface VideoTranscodeState {
    /** 任务状态：排队、进行中、完成、失败 */
    readonly status: 'queued' | 'running' | 'done' | 'failed'
    /** 0~1 的进度；排队与失败时为 0 */
    readonly progress: number
    /** 最终输出文件绝对路径 */
    readonly outputPath: string
    /** 失败原因；成功或进行中为 null */
    readonly error: string | null
}

/** 一次转码请求。 */
export interface VideoTranscodeRequest {
    /** 缓存键，同一键并发请求复用同一任务 */
    readonly cacheKey: string
    /** 源文件绝对路径 */
    readonly sourcePath: string
    /** 目标缓存文件绝对路径 */
    readonly outputPath: string
    /** 源时长毫秒，用于换算进度 */
    readonly durationMs: number
    /** 源是否有音轨 */
    readonly hasAudio: boolean
    /** 本次请求使用的编码器；不传时用队列默认编码器 */
    readonly encoder?: VideoEncoderChoice
}

/** 转码队列日志接口，只需要警告级别。 */
export interface VideoTranscodeLogger {
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
}

/** 转码队列参数。 */
export interface VideoTranscodeQueueOptions {
    /** ffmpeg 可执行文件路径 */
    readonly ffmpegPath: string
    /** 同时运行的转码进程数上限，默认 1：转码吃满 CPU，多路并行会让渲染进程卡顿 */
    readonly maxConcurrent?: number
    /** 默认视频编码器，默认软件编码 */
    readonly encoder?: VideoEncoderChoice
    /** 回退等事件的日志出口 */
    readonly logger?: VideoTranscodeLogger
}

/** 硬件编码失败的特征输出：出现即视为硬件不可用，改用软件编码重跑。 */
const hardwareFailurePattern =
    /no such filter|cannot load|not supported|openencodesessionex failed|function not implemented/i

/** 内部任务记录。 */
interface TranscodeJob {
    /** 请求参数 */
    readonly request: VideoTranscodeRequest
    /** 当前状态 */
    status: 'queued' | 'running' | 'done' | 'failed'
    /** 已处理毫秒 */
    processedMs: number
    /** 失败原因 */
    error: string | null
    /** 子进程句柄 */
    child: ChildProcess | null
}

/**
 * 判断硬件编码失败是否应回退软件编码。
 *
 * @param stderr ffmpeg 的 stderr 尾部
 * @returns 需要回退时为 true
 */
export function isHardwareFallbackTrigger(stderr: string): boolean {
    return hardwareFailurePattern.test(stderr)
}

/**
 * 把 ffmpeg 的失败输出翻译成明确的中文原因。
 *
 * 不允许静默降级：这里返回的文案会作为路由错误直接暴露给渲染层。
 *
 * @param stderr ffmpeg 的 stderr 尾部
 * @param exitCode 退出码
 * @returns 失败原因
 */
export function describeTranscodeFailure(stderr: string, exitCode: number | null): string {
    const text = stderr.trim()
    if (/no space left|disk full|enospc/i.test(text)) {
        return '磁盘空间不足，无法缓存转码结果'
    }
    if (
        /invalid data found|error while decoding|could not find codec|decoder.*not found/i.test(
            text,
        )
    ) {
        return `视频解码失败：${text.split(/\r?\n/).slice(-1)[0] ?? '源文件可能已损坏'}`
    }
    if (text !== '') {
        return `转码失败：${text.split(/\r?\n/).slice(-1)[0] ?? text}`
    }
    return `转码失败：ffmpeg 退出码 ${String(exitCode ?? -1)}`
}

/**
 * 视频转码队列。
 *
 * 同一缓存键只有一个任务；并发请求直接复用进行中的任务。
 * 队列串行执行，避免多路 x264 抢占全部核心。硬件编码失败时自动用软件编码重跑一次。
 */
export class VideoTranscodeQueue {
    private readonly ffmpegPath: string
    private readonly maxConcurrent: number
    private readonly encoder: VideoEncoderChoice
    private readonly logger: VideoTranscodeLogger | undefined
    private readonly jobs = new Map<string, TranscodeJob>()
    private readonly pending: string[] = []
    private readonly children = new Set<ChildProcess>()
    private running = 0
    private disposed = false

    /**
     * 创建转码队列。
     *
     * @param options 队列参数
     */
    constructor(options: VideoTranscodeQueueOptions) {
        this.ffmpegPath = options.ffmpegPath
        this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 1)
        this.encoder = options.encoder ?? softwareEncoder
        this.logger = options.logger
    }

    /**
     * 申请转码并返回当前状态。
     *
     * 缓存命中直接返回完成态；相同缓存键复用同一任务；否则入队。
     *
     * @param request 转码请求
     * @returns 当前状态快照
     */
    prepare(request: VideoTranscodeRequest): VideoTranscodeState {
        if (this.disposed) {
            return {
                status: 'failed',
                progress: 0,
                outputPath: request.outputPath,
                error: '引擎正在关闭，转码已取消',
            }
        }
        const existing = this.jobs.get(request.cacheKey)
        if (existing) {
            // 失败的任务允许重试：删除记录后按新请求重新入队，避免一次失败被永久缓存。
            if (existing.status !== 'failed') {
                return this.snapshot(existing)
            }
            this.jobs.delete(request.cacheKey)
        }
        if (existsSync(request.outputPath)) {
            const cached: TranscodeJob = {
                request,
                status: 'done',
                processedMs: request.durationMs,
                error: null,
                child: null,
            }
            this.jobs.set(request.cacheKey, cached)
            return this.snapshot(cached)
        }
        const job: TranscodeJob = {
            request,
            status: 'queued',
            processedMs: 0,
            error: null,
            child: null,
        }
        this.jobs.set(request.cacheKey, job)
        this.pending.push(request.cacheKey)
        this.startNext()
        return this.snapshot(job)
    }

    /**
     * 终止全部子进程并清理临时文件。
     *
     * @returns 无
     */
    dispose(): void {
        this.disposed = true
        this.pending.length = 0
        for (const child of this.children) {
            child.kill('SIGKILL')
        }
        this.children.clear()
        for (const job of this.jobs.values()) {
            if (job.status === 'running' || job.status === 'queued') {
                job.status = 'failed'
                job.error = '引擎正在关闭，转码已取消'
                rmSync(`${job.request.outputPath}.part`, { force: true })
            }
        }
    }

    /**
     * 生成任务状态快照。
     *
     * @param job 内部任务记录
     * @returns 状态快照
     */
    private snapshot(job: TranscodeJob): VideoTranscodeState {
        const progress =
            job.status === 'done' ? 1 : progressRatio(job.processedMs, job.request.durationMs)
        return {
            status: job.status,
            progress,
            outputPath: job.request.outputPath,
            error: job.error,
        }
    }

    /**
     * 按并发上限启动排队中的任务。
     *
     * @returns 无
     */
    private startNext(): void {
        while (!this.disposed && this.running < this.maxConcurrent) {
            const key = this.pending.shift()
            if (key === undefined) {
                return
            }
            const job = this.jobs.get(key)
            if (!job || job.status !== 'queued') {
                continue
            }
            this.start(job)
        }
    }

    /**
     * 启动单个转码任务，先用请求指定的编码器尝试。
     *
     * @param job 内部任务记录
     * @returns 无
     */
    private start(job: TranscodeJob): void {
        job.status = 'running'
        this.running += 1
        this.spawnAttempt(job, job.request.encoder ?? this.encoder, false)
    }

    /**
     * 启动一次 ffmpeg 尝试；硬件编码失败时用软件参数重跑一次。
     *
     * @param job 内部任务记录
     * @param encoder 本次尝试使用的编码器
     * @param isFallback 本次是否已是软件回退尝试
     * @returns 无
     */
    private spawnAttempt(
        job: TranscodeJob,
        encoder: VideoEncoderChoice,
        isFallback: boolean,
    ): void {
        const { request } = job
        const tempPath = `${request.outputPath}.part`
        try {
            mkdirSync(dirname(request.outputPath), { recursive: true })
            rmSync(tempPath, { force: true })
        } catch (error) {
            this.settle(
                job,
                `无法创建转码缓存目录：${error instanceof Error ? error.message : String(error)}`,
            )
            return
        }

        const args = buildTranscodeArgs({
            sourcePath: request.sourcePath,
            targetPath: tempPath,
            hasAudio: request.hasAudio,
            reportProgress: true,
            videoArgs: encoder.args,
        })
        let child: ChildProcess
        try {
            child = spawn(this.ffmpegPath, args, {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            })
        } catch (error) {
            this.settle(
                job,
                `转码启动失败：${error instanceof Error ? error.message : String(error)}`,
            )
            return
        }
        job.child = child
        this.children.add(child)
        let stderr = ''

        child.stdout?.on('data', (chunk: Buffer) => {
            const processed = parseFfmpegProgressChunk(chunk.toString())
            if (processed !== null && processed > job.processedMs) {
                job.processedMs = processed
            }
        })
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = `${stderr}${chunk.toString()}`.slice(-4000)
        })

        /**
         * 结束本次尝试并按结果收尾或回退。
         *
         * @param code 退出码
         * @param failure 显式失败原因
         * @returns 无
         */
        const finish = (code: number | null, failure?: string): void => {
            this.children.delete(child)
            job.child = null
            if (this.disposed) {
                this.settle(job, '引擎正在关闭，转码已取消')
                return
            }
            if (failure !== undefined) {
                this.settle(job, failure)
                return
            }
            if (code === 0) {
                try {
                    renameSync(tempPath, request.outputPath)
                    job.status = 'done'
                    job.processedMs = request.durationMs
                    this.release()
                } catch (error) {
                    this.settle(
                        job,
                        `转码结果落盘失败：${error instanceof Error ? error.message : String(error)}`,
                    )
                }
                return
            }
            if (!isFallback && encoder.hardware) {
                // 硬件编码不可用属于可恢复失败：清掉半成品，用软件参数重跑一次。
                // 进度不回退：job.processedMs 只增不减，重跑后继续往上走。
                rmSync(tempPath, { force: true })
                this.logger?.warn(
                    `硬件编码 ${encoder.name} 转码失败，回退到 ${softwareEncoder.name} 软件编码`,
                    { exitCode: code, detail: stderr.trim().split(/\r?\n/).slice(-1)[0] ?? '' },
                )
                this.spawnAttempt(job, softwareEncoder, true)
                return
            }
            this.settle(job, describeTranscodeFailure(stderr, code))
        }

        child.on('error', (error: Error) => {
            const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
            finish(
                null,
                missing ? '未找到 ffmpeg，无法转码该视频' : `转码进程异常：${error.message}`,
            )
        })
        child.on('close', (code) => {
            if (job.status !== 'running') {
                // error 事件已经收尾，这里避免重复结算。
                return
            }
            finish(code)
        })
    }

    /**
     * 以失败态结束任务，清理临时文件并让出并发位。
     *
     * @param job 内部任务记录
     * @param error 失败原因
     * @returns 无
     */
    private settle(job: TranscodeJob, error: string): void {
        job.status = 'failed'
        job.error = error
        rmSync(`${job.request.outputPath}.part`, { force: true })
        this.release()
    }

    /**
     * 让出并发位并继续排队中的任务。
     *
     * @returns 无
     */
    private release(): void {
        this.running = Math.max(0, this.running - 1)
        this.startNext()
    }
}
