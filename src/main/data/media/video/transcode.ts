import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { softwareEncoder, type VideoEncoderChoice } from './encoders'
import { buildTranscodeArgs } from './fingerprint'
import { parseFfmpegProgressChunk, progressRatio } from './progress'

/** 转码优先级：用户点开的视频最高，后台预取最低；同优先级按入队先后。 */
export type VideoTranscodePriority = 'high' | 'normal' | 'low'

/** 转码任务对外可见状态。 */
export interface VideoTranscodeState {
    /** 任务状态：排队、进行中、完成、失败、已取消 */
    readonly status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
    /** 0~1 的进度；排队与失败时为 0 */
    readonly progress: number
    /** 最终输出文件绝对路径 */
    readonly outputPath: string
    /** 失败原因；成功、进行中、排队时为 null；取消时为取消原因 */
    readonly error: string | null
    /** 预计剩余毫秒数；仅进行中且已有足够进度时给出，其它状态为 null */
    readonly etaMs: number | null
    /** 排队位置（从 1 开始）；进行中、完成、失败、取消为 0 */
    readonly queuePosition: number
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
    /** 优先级；默认 normal。高优先级排队任务会插到低优先级任务之前 */
    readonly priority?: VideoTranscodePriority
}

/** 转码队列日志接口，只需要警告级别。 */
export interface VideoTranscodeLogger {
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
}

/** 转码队列参数。 */
export interface VideoTranscodeQueueOptions {
    /** ffmpeg 可执行文件路径，或首次转码时才解析的惰性函数（避免启动期 spawnSync） */
    readonly ffmpegPath: string | (() => string)
    /** 同时运行的转码进程数上限，默认 1：转码吃满 CPU，多路并行会让渲染进程卡顿 */
    readonly maxConcurrent?: number
    /** 默认视频编码器，默认软件编码 */
    readonly encoder?: VideoEncoderChoice
    /** 回退等事件的日志出口 */
    readonly logger?: VideoTranscodeLogger
    /** 子进程启动器；测试可注入替身，避免真正启动 ffmpeg */
    readonly spawnProcess?: typeof spawn
    /** 当前时间来源；测试可注入假时钟 */
    readonly now?: () => number
}

/** 硬件编码失败的特征输出：出现即视为硬件不可用，改用软件编码重跑。 */
const hardwareFailurePattern =
    /no such filter|cannot load|not supported|openencodesessionex failed|function not implemented/i

/** 内部任务记录。 */
interface TranscodeJob {
    /** 请求参数 */
    readonly request: VideoTranscodeRequest
    /** 当前状态 */
    status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
    /** 当前优先级（排队时可由更高优先级请求提升） */
    priority: VideoTranscodePriority
    /** 入队序号，用于同优先级 FIFO */
    sequence: number
    /** 已处理毫秒 */
    processedMs: number
    /** 失败或取消原因 */
    error: string | null
    /** 开始运行的时间戳（毫秒）；未开始为 null */
    startedAt: number | null
    /** 是否已请求取消：子进程退出后按取消收尾 */
    cancelRequested: boolean
    /** 子进程句柄 */
    child: ChildProcess | null
    /** 取消后等待子进程退出的兜底定时器 */
    killTimer: ReturnType<typeof setTimeout> | null
}

/** 取消运行中任务后等待 close 的兜底时长；超时后强制收尾，避免队列永久卡住。 */
const CANCEL_SETTLE_TIMEOUT_MS = 3_000

/**
 * 判断缓存输出是否可用：存在且非空，0 字节或截断文件不能被当成已完成。
 *
 * @param path 缓存文件路径
 * @returns 可用于直接返回 done 时为 true
 */
function isUsableCachedOutput(path: string): boolean {
    try {
        const info = statSync(path)
        return info.isFile() && info.size > 0
    } catch {
        return false
    }
}

/** 优先级排序权重：数值越小越先执行。 */
const priorityRank: Record<VideoTranscodePriority, number> = {
    high: 0,
    normal: 1,
    low: 2,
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

/** 已完成/失败转码记录上限：超出时按插入顺序清理最旧记录，避免 jobs 随浏览视频无限增长（ENG-19）。 */
const MAX_TRANSCODE_JOBS = 200

/**
 * 视频转码队列。
 *
 * 同一缓存键只有一个任务；并发请求直接复用进行中的任务。
 * 队列串行执行，避免多路视频编码抢占全部核心。首选编码器失败时自动用软件编码重跑一次。
 */
export class VideoTranscodeQueue {
    private readonly ffmpegPath: string | (() => string)
    private readonly maxConcurrent: number
    private readonly encoder: VideoEncoderChoice
    private readonly logger: VideoTranscodeLogger | undefined
    private readonly spawnProcess: typeof spawn
    private readonly now: () => number
    private readonly jobs = new Map<string, TranscodeJob>()
    private readonly pending: string[] = []
    private readonly children = new Set<ChildProcess>()
    private running = 0
    private disposed = false
    private nextSequence = 0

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
        this.spawnProcess = options.spawnProcess ?? spawn
        this.now = options.now ?? Date.now
    }

    /**
     * 清理过多的已完成/失败记录，避免 jobs 映射无限增长（ENG-19）。
     *
     * @returns 无
     */
    private pruneJobs(): void {
        if (this.jobs.size <= MAX_TRANSCODE_JOBS) {
            return
        }
        for (const [key, job] of this.jobs) {
            if (this.jobs.size <= MAX_TRANSCODE_JOBS) {
                break
            }
            if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
                this.jobs.delete(key)
            }
        }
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
                etaMs: null,
                queuePosition: 0,
            }
        }
        const existing = this.jobs.get(request.cacheKey)
        if (existing) {
            // 失败或已取消的任务允许重试：删除记录后按新请求重新入队，避免一次失败被永久缓存。
            if (existing.status !== 'failed' && existing.status !== 'cancelled') {
                this.promotePriority(existing, request.priority ?? 'normal')
                return this.snapshot(existing)
            }
            this.jobs.delete(request.cacheKey)
        }
        if (isUsableCachedOutput(request.outputPath)) {
            const cached: TranscodeJob = {
                request,
                status: 'done',
                priority: request.priority ?? 'normal',
                sequence: this.nextSequence,
                processedMs: request.durationMs,
                error: null,
                startedAt: null,
                cancelRequested: false,
                child: null,
                killTimer: null,
            }
            this.nextSequence += 1
            this.jobs.set(request.cacheKey, cached)
            this.pruneJobs()
            return this.snapshot(cached)
        }
        // 残留的 0 字节/损坏缓存清掉重转，避免永远命中 done。
        try {
            rmSync(request.outputPath, { force: true })
        } catch {
            // 清不掉时仍尝试重转，rename 落盘阶段会给出明确失败原因。
        }
        const job: TranscodeJob = {
            request,
            status: 'queued',
            priority: request.priority ?? 'normal',
            sequence: this.nextSequence,
            processedMs: 0,
            error: null,
            startedAt: null,
            cancelRequested: false,
            child: null,
            killTimer: null,
        }
        this.nextSequence += 1
        this.jobs.set(request.cacheKey, job)
        this.pending.push(request.cacheKey)
        this.sortPending()
        this.pruneJobs()
        this.startNext()
        return this.snapshot(job)
    }

    /**
     * 取消指定缓存键的转码任务。
     *
     * 排队任务直接出队并标记取消；运行中任务请求终止子进程，待进程退出后清理临时文件并按取消收尾。
     *
     * @param cacheKey 缓存键
     * @returns 是否找到并取消了任务；已完成、已失败或已取消时返回 false
     */
    cancel(cacheKey: string): boolean {
        const job = this.jobs.get(cacheKey)
        if (!job) {
            return false
        }
        if (job.status === 'queued') {
            const index = this.pending.indexOf(cacheKey)
            if (index >= 0) {
                this.pending.splice(index, 1)
            }
            job.status = 'cancelled'
            job.error = '转码已取消'
            return true
        }
        if (job.status === 'running') {
            job.cancelRequested = true
            const child = job.child
            if (child && child.exitCode === null) {
                try {
                    child.kill('SIGKILL')
                } catch {
                    // 进程可能刚退出：close 事件会按取消收尾。
                }
                // 子进程占用或迟迟不发 close 时强制收尾，避免 running 计数泄漏、队列卡死。
                if (job.killTimer === null) {
                    job.killTimer = setTimeout(() => {
                        job.killTimer = null
                        this.settle(job, '转码已取消', 'cancelled')
                    }, CANCEL_SETTLE_TIMEOUT_MS)
                }
            } else {
                this.settle(job, '转码已取消', 'cancelled')
            }
            return true
        }
        return false
    }

    /**
     * 排队中的同键请求若优先级更高，则提升并重新排序等待队列。
     *
     * @param job 已存在的任务
     * @param priority 新请求的优先级
     * @returns 无
     */
    private promotePriority(job: TranscodeJob, priority: VideoTranscodePriority): void {
        if (job.status !== 'queued' || priorityRank[priority] >= priorityRank[job.priority]) {
            return
        }
        job.priority = priority
        this.sortPending()
    }

    /**
     * 按优先级与入队序号重排等待队列。
     *
     * @returns 无
     */
    private sortPending(): void {
        this.pending.sort((left, right) => {
            const leftJob = this.jobs.get(left)
            const rightJob = this.jobs.get(right)
            if (!leftJob || !rightJob) {
                return 0
            }
            return (
                priorityRank[leftJob.priority] - priorityRank[rightJob.priority] ||
                leftJob.sequence - rightJob.sequence
            )
        })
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
            try {
                child.kill('SIGKILL')
            } catch {
                // 子进程可能已退出，继续结算任务。
            }
        }
        this.children.clear()
        for (const job of this.jobs.values()) {
            if (job.killTimer !== null) {
                clearTimeout(job.killTimer)
                job.killTimer = null
            }
            if (job.status === 'running') {
                job.cancelRequested = true
                this.settle(job, '引擎正在关闭，转码已取消')
            } else if (job.status === 'queued') {
                job.status = 'failed'
                job.error = '引擎正在关闭，转码已取消'
                this.removeTempQuietly(job)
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
        const queuePosition =
            job.status === 'queued' ? this.pending.indexOf(job.request.cacheKey) + 1 : 0
        return {
            status: job.status,
            progress,
            outputPath: job.request.outputPath,
            error: job.error,
            etaMs: this.estimateEta(job),
            queuePosition,
        }
    }

    /**
     * 估计运行中任务的剩余时间。
     *
     * 以「已用实际耗时 / 已处理媒体时长」推算剩余；进度过小或刚开始运行时
     * 估计噪声很大，返回 null 让界面只显示百分比。排队、完成、失败与取消为 null。
     *
     * @param job 内部任务记录
     * @returns 预计剩余毫秒数或 null
     */
    private estimateEta(job: TranscodeJob): number | null {
        if (job.status !== 'running' || job.startedAt === null) {
            return null
        }
        const durationMs = job.request.durationMs
        if (durationMs <= 0 || job.processedMs <= 0) {
            return null
        }
        const elapsedMs = this.now() - job.startedAt
        if (elapsedMs < 500) {
            return null
        }
        if (job.processedMs >= durationMs) {
            return 0
        }
        const remaining = Math.round((elapsedMs * (durationMs - job.processedMs)) / job.processedMs)
        return Math.min(Math.max(0, remaining), 24 * 60 * 60 * 1000)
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
        job.startedAt = this.now()
        job.cancelRequested = false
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
            const ffmpegBinary =
                typeof this.ffmpegPath === 'function' ? this.ffmpegPath() : this.ffmpegPath
            child = this.spawnProcess(ffmpegBinary, args, {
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
            if (job.killTimer !== null) {
                clearTimeout(job.killTimer)
                job.killTimer = null
            }
            if (job.status !== 'running') {
                return
            }
            if (job.cancelRequested) {
                this.settle(job, '转码已取消', 'cancelled')
                return
            }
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
                    // rename 失败时临时文件可能仍占用，settle 内静默清理并保证释放并发位。
                    this.settle(
                        job,
                        `转码结果落盘失败：${error instanceof Error ? error.message : String(error)}`,
                    )
                }
                return
            }
            if (!isFallback && encoder.name !== softwareEncoder.name) {
                // 硬件编码器或其它软件候选不可用属于可恢复失败：清掉半成品，用兜底软件编码重跑一次。
                // 进度不回退：job.processedMs 只增不减，重跑后继续往上走。
                this.removeTempQuietly(job)
                this.logger?.warn(
                    `编码器 ${encoder.name} 转码失败，回退到 ${softwareEncoder.name} 软件编码`,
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
    private settle(
        job: TranscodeJob,
        error: string,
        status: 'failed' | 'cancelled' = 'failed',
    ): void {
        if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
            return
        }
        const wasRunning = job.status === 'running'
        if (job.killTimer !== null) {
            clearTimeout(job.killTimer)
            job.killTimer = null
        }
        job.status = status
        job.error = error
        this.removeTempQuietly(job)
        // 只有真正占过并发位的任务才释放，避免失败启动重复扣减。
        if (wasRunning) {
            this.release()
        }
    }

    /**
     * 清理转码临时文件；清理失败不能阻断状态结算与并发位释放。
     *
     * @param job 内部任务记录
     * @returns 无
     */
    private removeTempQuietly(job: TranscodeJob): void {
        try {
            rmSync(`${job.request.outputPath}.part`, { force: true })
        } catch {
            // 文件可能被占用或已删除，留给缓存清理回收。
        }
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
