/**
 * 主进程侧计算任务宿主：用 Electron `utilityProcess` 承载哈希与图像分析 worker。
 *
 * 内核运行在主进程内，计算任务直接经 {@link MainComputeHost.createPool} 提交到这里的
 * 常驻 utilityProcess 池：每个槽位同一时刻只跑一个任务，完成后槽位保留并复用；
 * 进程崩溃只影响当前任务，槽位移除后下一次提交会重建。
 * 依赖 `utilityProcess.fork` 只能在主进程调用，因此计算进程统一由这里管理。
 */
import { utilityProcess } from 'electron'
import { resolveBuiltWorkerPath } from '../worker-path'
import type { ComputePoolLike, ComputeTask } from '../data/jobs/compute-pool'
import { mainLogger } from '../util/logger'

/** 主进程可注入的最小 utilityProcess 子进程接口（便于单测）。 */
export interface ComputeHostChild {
    /** 注册消息回调 */
    on(event: 'message', listener: (message: unknown) => void): unknown
    /** 注册退出回调 */
    on(event: 'exit', listener: (code: number) => void): unknown
    /** 发送消息 */
    postMessage(message: unknown): void
    /** 终止进程 */
    kill(): boolean
    /** 进程号；退出后为 undefined */
    readonly pid?: number | undefined
    /** 子进程标准输出（stdio=pipe 时存在） */
    readonly stdout?: NodeJS.ReadableStream | null
    /** 子进程错误输出（stdio=pipe 时存在） */
    readonly stderr?: NodeJS.ReadableStream | null
}

/** 计算宿主参数。 */
export interface ComputeHostOptions {
    /** 把结果/不可用通知回传引擎的消息出口 */
    readonly post: (message: unknown) => void
    /** 解析构建产物 worker 路径；测试可注入 */
    readonly resolveWorker?: (file: string) => string | null
    /** 启动子进程；测试可注入 */
    readonly spawnWorker?: (path: string, serviceName: string) => ComputeHostChild
}

/** 主进程回给引擎的结果消息。 */
export interface ComputeHostResult {
    readonly kind: 'compute-result'
    readonly pool: 'hash' | 'analyze'
    readonly id: number
    readonly ok: boolean
    readonly result?: unknown
    readonly error?: string
    readonly unavailable?: boolean
}

/** 计算任务（与引擎侧协议一致，结构化克隆传输）。 */
interface HostTask {
    readonly kind:
        'hash' | 'analyze' | 'encode' | 'encode-buffer' | 'encode-profile' | 'image-metadata'
    readonly payload: Record<string, unknown>
}

/** worker 不可用（文件缺失或 utilityProcess 启动失败）：内核据此回退本地线程池。 */
class ComputeUnavailableError extends Error {}

/** 单个计算任务的看门狗超时：worker 卡死时不能永久占用槽位。 */
const HOST_TASK_TIMEOUT_MS = 20_000

/** 池内任务。 */
interface HostJob {
    readonly id: number
    readonly task: HostTask
    readonly resolve: (value: unknown) => void
    readonly reject: (reason: unknown) => void
    state: 'queued' | 'running'
    slot: HostSlot | null
    /** 运行看门狗定时器 */
    timer: ReturnType<typeof setTimeout> | null
}

/** worker 槽位。 */
interface HostSlot {
    readonly child: ComputeHostChild
    job: HostJob | null
}

/**
 * 启动一个 Electron utilityProcess 计算 worker。
 *
 * @param path worker 绝对路径
 * @param serviceName 进程服务名（app.getAppMetrics 可见）
 * @returns 子进程句柄
 */
function defaultSpawnWorker(path: string, serviceName: string): ComputeHostChild {
    return utilityProcess.fork(path, [], {
        serviceName,
        stdio: 'pipe',
        env: { ...process.env },
    })
}

/**
 * 把计算子进程输出转入主日志，避免 worker 内异常只留在被丢弃的 stderr。
 *
 * @param child 子进程
 * @param serviceName 服务名
 * @returns 无
 */
function attachWorkerOutput(child: ComputeHostChild, serviceName: string): void {
    child.stdout?.on('data', (chunk: Buffer) => {
        mainLogger.warn(`[compute] ${serviceName} stdout`, {
            output: chunk.toString().slice(-2000),
        })
    })
    child.stderr?.on('data', (chunk: Buffer) => {
        mainLogger.warn(`[compute] ${serviceName} stderr`, {
            output: chunk.toString().slice(-2000),
        })
    })
}

/** 单个种类的 utilityProcess 计算池。 */
class UtilityComputePool {
    private readonly poolName: 'hash' | 'analyze'
    private readonly workerFile: string
    private readonly size: number
    private readonly spawner: (path: string, serviceName: string) => ComputeHostChild
    private readonly resolveWorker: (file: string) => string | null
    private readonly queue: HostJob[] = []
    private readonly slots: HostSlot[] = []
    private readonly jobs = new Map<number, HostJob>()
    private closed = false

    /**
     * 创建池。
     *
     * @param poolName 池名
     * @param workerFile worker 文件名
     * @param size 并发上限
     * @param options 宿主注入
     */
    constructor(
        poolName: 'hash' | 'analyze',
        workerFile: string,
        size: number,
        options: ComputeHostOptions,
    ) {
        this.poolName = poolName
        this.workerFile = workerFile
        this.size = Math.max(1, size)
        this.resolveWorker = options.resolveWorker ?? resolveBuiltWorkerPath
        this.spawner = options.spawnWorker ?? defaultSpawnWorker
    }

    /**
     * 提交任务。
     *
     * @param id 任务 ID（引擎生成，回传时原样带回）
     * @param task 计算任务
     * @returns 任务结果
     */
    submit(id: number, task: HostTask): Promise<unknown> {
        if (this.closed) {
            return Promise.reject(new Error('计算宿主已关闭'))
        }
        return new Promise<unknown>((resolve, reject) => {
            const job: HostJob = {
                id,
                task,
                resolve,
                reject,
                state: 'queued',
                slot: null,
                timer: null,
            }
            this.jobs.set(id, job)
            this.queue.push(job)
            this.pump()
        })
    }

    /**
     * 取消排队或运行中的任务。
     *
     * @param id 任务 ID
     * @returns 是否找到并取消
     */
    cancel(id: number): boolean {
        const job = this.jobs.get(id)
        if (!job) {
            return false
        }
        if (job.state === 'queued') {
            const index = this.queue.indexOf(job)
            if (index >= 0) {
                this.queue.splice(index, 1)
            }
            this.settle(job, false, new Error('计算任务已取消'))
            return true
        }
        const slot = job.slot
        job.slot = null
        this.clearJobTimer(job)
        if (slot) {
            slot.job = null
            const index = this.slots.indexOf(slot)
            if (index >= 0) {
                this.slots.splice(index, 1)
            }
            try {
                slot.child.kill()
            } catch {
                // 子进程可能已退出。
            }
        }
        this.settle(job, false, new Error('计算任务已取消'))
        this.pump()
        return true
    }

    /**
     * 清理任务看门狗定时器。
     *
     * @param job 任务
     * @returns 无
     */
    private clearJobTimer(job: HostJob): void {
        if (job.timer !== null) {
            clearTimeout(job.timer)
            job.timer = null
        }
    }

    /**
     * 结算任务并从登记表移除。
     *
     * @param job 任务
     * @param ok 是否成功
     * @param value 结果或错误
     * @returns 无
     */
    private settle(job: HostJob, ok: boolean, value: unknown): void {
        if (!this.jobs.has(job.id)) {
            return
        }
        this.clearJobTimer(job)
        this.jobs.delete(job.id)
        if (ok) {
            job.resolve(value)
        } else {
            job.reject(value)
        }
    }

    /** 调度队列：优先复用空闲槽位，没有空闲槽位且未达上限时再启动新进程。 */
    private pump(): void {
        if (this.closed) {
            return
        }
        while (this.queue.length > 0) {
            const job = this.queue.shift()
            if (!job) {
                return
            }
            if (job.state !== 'queued') {
                continue
            }
            let slot = this.slots.find((item) => item.job === null)
            if (!slot) {
                if (this.slots.length >= this.size) {
                    // 槽位全忙：放回队首，等某个槽位完成时再调度。
                    this.queue.unshift(job)
                    return
                }
                try {
                    slot = this.spawnSlot()
                } catch (error) {
                    this.settle(
                        job,
                        false,
                        error instanceof ComputeUnavailableError
                            ? error
                            : new ComputeUnavailableError(
                                  `计算 worker 启动失败：${error instanceof Error ? error.message : String(error)}`,
                              ),
                    )
                    continue
                }
            }
            this.dispatch(slot, job)
        }
    }

    /**
     * 启动一个新槽位并挂上消息/退出回调。
     *
     * @returns 新槽位
     */
    private spawnSlot(): HostSlot {
        const path = this.resolveWorker(this.workerFile)
        if (path === null) {
            throw new ComputeUnavailableError(`缺少计算 worker：${this.workerFile}`)
        }
        const child = this.spawner(path, `picturex-compute-${this.poolName}`)
        attachWorkerOutput(child, `picturex-compute-${this.poolName}`)
        const slot: HostSlot = { child, job: null }
        this.slots.push(slot)
        child.on('message', (message) => {
            this.handleMessage(slot, message)
        })
        child.on('exit', (code) => {
            this.handleExit(slot, code)
        })
        return slot
    }

    /**
     * 把任务投递给指定槽位。
     *
     * @param slot 槽位
     * @param job 任务
     * @returns 无
     */
    private dispatch(slot: HostSlot, job: HostJob): void {
        slot.job = job
        job.state = 'running'
        job.slot = slot
        this.clearJobTimer(job)
        job.timer = setTimeout(() => {
            job.timer = null
            if (slot.job !== job || this.closed) {
                return
            }
            slot.job = null
            job.slot = null
            const index = this.slots.indexOf(slot)
            if (index >= 0) {
                this.slots.splice(index, 1)
            }
            try {
                slot.child.kill()
            } catch {
                // 子进程可能已退出。
            }
            this.settle(job, false, new Error(`${this.poolName} 计算任务超时`))
            this.pump()
        }, HOST_TASK_TIMEOUT_MS)
        try {
            slot.child.postMessage({ task: job.task })
        } catch (error) {
            this.clearJobTimer(job)
            slot.job = null
            job.slot = null
            const index = this.slots.indexOf(slot)
            if (index >= 0) {
                this.slots.splice(index, 1)
            }
            try {
                slot.child.kill()
            } catch {
                // 忽略。
            }
            this.settle(job, false, error)
            this.pump()
        }
    }

    /**
     * 处理 worker 回传的结果。
     *
     * @param slot 槽位
     * @param message 原始消息
     * @returns 无
     */
    private handleMessage(slot: HostSlot, message: unknown): void {
        const payload = message as { ok?: boolean; result?: unknown; error?: string } | undefined
        const job = slot.job
        if (!job) {
            return
        }
        slot.job = null
        job.slot = null
        if (payload?.ok === true) {
            this.settle(job, true, payload.result)
        } else {
            this.settle(job, false, new Error(payload?.error ?? `${this.poolName} 计算任务失败`))
        }
        this.pump()
    }

    /**
     * 处理 worker 进程退出：当前任务失败、槽位移除，下一次提交会重建进程。
     *
     * @param slot 槽位
     * @param code 退出码
     * @returns 无
     */
    private handleExit(slot: HostSlot, code: number): void {
        const index = this.slots.indexOf(slot)
        if (index >= 0) {
            this.slots.splice(index, 1)
        }
        const job = slot.job
        slot.job = null
        if (job) {
            job.slot = null
            this.settle(job, false, new Error(`计算 utility 进程已退出 code=${String(code)}`))
        }
        this.pump()
    }

    /** 关闭池：终止全部子进程并拒绝剩余任务。 */
    close(): void {
        this.closed = true
        // 先拒绝再清空：close 期间可能触发 settle / pump 回调，保持表已清空。
        const jobs = [...this.jobs.values()]
        this.jobs.clear()
        this.queue.length = 0
        for (const job of jobs) {
            job.slot = null
            job.state = 'queued'
            this.clearJobTimer(job)
            job.reject(new Error('计算宿主已关闭'))
        }
        const slots = this.slots.splice(0)
        for (const slot of slots) {
            slot.job = null
            try {
                slot.child.kill()
            } catch {
                // 忽略。
            }
        }
    }

    /** 池的并发上限（槽位数量）。 */
    get capacity(): number {
        return this.size
    }
}

/** 主进程计算宿主：管理 hash 与 analyze 两个 utilityProcess 池。 */
export class MainComputeHost {
    private readonly post: (message: unknown) => void
    private readonly pools: Record<'hash' | 'analyze', UtilityComputePool>
    private closed = false

    /**
     * 创建计算宿主。
     *
     * @param options 宿主参数
     */
    constructor(options: ComputeHostOptions) {
        this.post = options.post
        this.pools = {
            hash: new UtilityComputePool('hash', 'hash-worker.js', 4, options),
            analyze: new UtilityComputePool('analyze', 'analyze-worker.js', 2, options),
        }
    }

    /**
     * 处理来自引擎的消息（compute-run / compute-cancel / compute-close）；其它消息忽略。
     *
     * @param message 原始消息
     * @returns 无
     */
    handleMessage(message: unknown): void {
        const value = message as
            { kind?: string; pool?: string; id?: unknown; task?: unknown } | undefined
        const pool = value?.pool === 'hash' || value?.pool === 'analyze' ? value.pool : null
        if (value?.kind === 'compute-run' && pool !== null && typeof value.id === 'number') {
            const task = value.task as HostTask
            this.pools[pool]
                .submit(value.id, task)
                .then((result) => {
                    this.send({
                        kind: 'compute-result',
                        pool,
                        id: value.id as number,
                        ok: true,
                        result,
                    })
                })
                .catch((error: unknown) => {
                    const unavailable = error instanceof ComputeUnavailableError
                    this.send({
                        kind: 'compute-result',
                        pool,
                        id: value.id as number,
                        ok: false,
                        error: error instanceof Error ? error.message : String(error),
                        ...(unavailable ? { unavailable: true } : {}),
                    })
                })
            return
        }
        if (value?.kind === 'compute-cancel' && pool !== null && typeof value.id === 'number') {
            this.pools[pool].cancel(value.id)
            return
        }
        if (value?.kind === 'compute-close') {
            this.close()
        }
    }

    /**
     * 回传结果；引擎已退出时忽略发送失败。
     *
     * @param message 结果消息
     * @returns 无
     */
    private send(message: ComputeHostResult): void {
        try {
            this.post(message)
        } catch {
            // 引擎已退出或端口已关闭：结果无处可送。
        }
    }

    /**
     * 创建供同进程内核直接使用的类型化计算池适配器。
     *
     * 不再经过 parentPort 消息协议；取消信号直接转为池内任务取消。
     *
     * @param pool 池种类
     * @returns 计算池接口
     */
    createPool(pool: 'hash' | 'analyze'): ComputePoolLike {
        let counter = 0
        const target = this.pools[pool]
        return {
            concurrency: target.capacity,
            run: <T>(task: ComputeTask, signal?: AbortSignal): Promise<T> => {
                if (this.closed) {
                    return Promise.reject(new Error('计算宿主已关闭'))
                }
                if (signal?.aborted === true) {
                    return Promise.reject(new Error('计算任务已取消'))
                }
                counter += 1
                const id = counter
                return new Promise<T>((resolve, reject) => {
                    const onAbort = (): void => {
                        target.cancel(id)
                    }
                    signal?.addEventListener('abort', onAbort, { once: true })
                    target
                        .submit(id, task)
                        .then((result) => resolve(result as T), reject)
                        .finally(() => {
                            signal?.removeEventListener('abort', onAbort)
                        })
                })
            },
            close: async () => {
                // 计算宿主与内核同生命周期，由宿主统一关闭。
            },
        }
    }

    /** 关闭全部计算进程（引擎退出时调用）。 */
    close(): void {
        if (this.closed) {
            return
        }
        this.closed = true
        this.pools.hash.close()
        this.pools.analyze.close()
    }
}
