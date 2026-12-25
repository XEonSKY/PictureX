import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import type { Serializable } from 'node:worker_threads'
import { resolveBuiltWorkerPath } from '../../worker-path'

/** 计算任务描述。 */
export interface ComputeTask {
    /** 任务种类 */
    readonly kind:
        | 'hash'
        | 'analyze'
        | 'encode'
        | 'encode-buffer'
        | 'encode-profile'
        | 'image-metadata'
        | 'sql-query'
    /** 任务载荷，需可结构化克隆 */
    readonly payload: Record<string, unknown>
}

/** 内联回退实现。 */
export type InlineCompute = (task: ComputeTask) => Promise<unknown>

/** 计算后端类型。 */
export type ComputeBackend = 'threads' | 'child'

/** 线程池参数。 */
export interface ComputePoolOptions {
    /** 最大并发数 */
    readonly size: number
    /** 构建产物中的 worker 文件名，如 `hash-worker.js` */
    readonly workerFile: string
    /** worker 不可用时的主线程回退实现 */
    readonly inline: InlineCompute
    /** 日志标签 */
    readonly label: string
    /** 后端；省略时读 `PX_WORKER_POOL`，默认 `threads` */
    readonly backend?: ComputeBackend
}

/**
 * 计算 worker 句柄的最小抽象。
 *
 * `worker_threads.Worker` 与 `child_process` 子进程都归一到这一接口：投递任务、接收结果、
 * 异常/退出回调、终止。池本身只依赖该抽象，切换后端不改调度逻辑。
 */
interface ComputeWorker {
    /**
     * 投递一条任务。
     *
     * @param message 任务消息
     * @returns 无
     */
    post(message: unknown): void
    /**
     * 注册结果回调。
     *
     * @param handler 收到一条结果消息
     * @returns 无
     */
    onResult(handler: (message: unknown) => void): void
    /**
     * 注册异常/退出回调；任何非正常结束（含子进程 exit(0)）都触发，槽位随即移除。
     *
     * @param handler 失败原因
     * @returns 无
     */
    onDead(handler: (reason: Error) => void): void
    /**
     * 终止 worker 并等待退出。
     *
     * @returns 完成信号
     */
    terminate(): Promise<void>
}

/** 排队中的任务。 */
interface PendingJob {
    readonly id: number
    readonly task: ComputeTask
    readonly resolve: (value: unknown) => void
    readonly reject: (reason: unknown) => void
    /** 取消信号，可能为空 */
    readonly signal?: AbortSignal
    /** 是否已被取消 */
    aborted: boolean
}

/** 工作槽位。 */
interface WorkerSlot {
    readonly worker: ComputeWorker
    job: PendingJob | null
}

/**
 * 解析计算后端。
 *
 * `PX_WORKER_POOL=child` 用 `child_process` 子进程（原生段错只崩子进程、可重拉）；
 * 其余（含缺省）用 `worker_threads`，保持既有行为。
 *
 * @param env 环境变量
 * @returns 后端
 */
export function resolveComputeBackend(env: NodeJS.ProcessEnv = process.env): ComputeBackend {
    return env['PX_WORKER_POOL'] === 'child' ? 'child' : 'threads'
}

/**
 * 以 `worker_threads` 启动一个计算 worker。
 *
 * @param path worker 绝对路径
 * @returns worker 句柄
 */
function createThreadWorker(path: string): ComputeWorker {
    const worker = new Worker(path)
    return {
        post: (message) => {
            worker.postMessage(message)
        },
        onResult: (handler) => {
            worker.on('message', handler)
        },
        onDead: (handler) => {
            worker.on('error', (error: unknown) => {
                handler(error instanceof Error ? error : new Error(String(error)))
            })
            worker.on('exit', (code) => {
                if (code !== 0) {
                    handler(new Error(`worker_threads 线程已退出 code=${String(code)}`))
                }
            })
        },
        terminate: () => worker.terminate().then(() => undefined),
    }
}

/**
 * 以 `child_process` 启动一个计算子进程。
 *
 * 用 Electron 自身的可执行文件 fork，使子进程具备原生模块与 asar 支持；`serialization:'advanced'`
 * 让消息按 V8 序列化，保留 Buffer/Date（与 worker_threads 的结构化克隆语义一致）。
 *
 * @param path worker 绝对路径
 * @returns worker 句柄
 */
function createChildWorker(path: string): ComputeWorker {
    const child = spawn(process.execPath, [path], {
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        // fork 语义：Electron 入口需要该标记把子进程当纯 Node 运行 worker 脚本。
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        serialization: 'advanced',
    })
    let dead = false
    let deadHandler: (reason: Error) => void = () => {}
    const fireDead = (reason: Error): void => {
        if (dead) {
            return
        }
        dead = true
        deadHandler(reason)
    }
    child.on('error', (error) => {
        fireDead(error)
    })
    child.on('exit', (code, signal) => {
        // 任何退出（含 code 0）都视为该 worker 结束；正常任务流里子进程不应自行退出。
        fireDead(new Error(`计算子进程已退出 code=${String(code)} signal=${String(signal)}`))
    })
    return {
        post: (message) => {
            child.send(message as Serializable)
        },
        onResult: (handler) => {
            child.on('message', (message: unknown) => {
                handler(message)
            })
        },
        onDead: (handler) => {
            deadHandler = handler
        },
        terminate: async () => {
            if (child.exitCode === null && !child.killed) {
                child.kill('SIGKILL')
            }
            await new Promise<void>((resolve) => {
                if (child.exitCode !== null) {
                    resolve()
                    return
                }
                child.once('exit', () => resolve())
            })
        },
    }
}

/** 上层只依赖的最小计算池接口：本地 worker 池与远程 utilityProcess 代理池都满足。 */
export interface ComputePoolLike {
    /** 并发上限 */
    readonly concurrency: number
    /**
     * 提交任务并等待结果。
     *
     * @typeParam T 结果类型
     * @param task 计算任务
     * @param signal 取消信号
     * @returns 任务结果
     */
    run: <T>(task: ComputeTask, signal?: AbortSignal) => Promise<T>
    /** 关闭池并拒绝剩余任务 */
    close: () => Promise<void>
}

/**
 * 计算 worker 池：把哈希与图像分析放到独立线程/子进程，避免阻塞引擎事件循环。
 *
 * 后端由 `PX_WORKER_POOL` 选择（默认 `worker_threads`）。worker 不可用（测试环境或打包异常）
 * 或子进程崩溃时自动降级为主线程内联执行，保证任务不丢。
 */
export class ComputePool {
    private readonly size: number
    private readonly inline: InlineCompute
    private readonly label: string
    private readonly workerPath: string | null
    private readonly spawnWorker: (path: string) => ComputeWorker
    private readonly queue: PendingJob[] = []
    private readonly slots: WorkerSlot[] = []
    private inlineJobs = 0
    private inlineOnly = false
    private closed = false
    private counter = 0

    /**
     * 创建 worker 池。
     *
     * @param options 池参数
     */
    constructor(options: ComputePoolOptions) {
        this.size = Math.max(1, Math.floor(options.size))
        this.inline = options.inline
        this.label = options.label
        this.workerPath = resolveBuiltWorkerPath(options.workerFile)
        const backend = options.backend ?? resolveComputeBackend()
        this.spawnWorker = backend === 'child' ? createChildWorker : createThreadWorker
        if (!this.workerPath) {
            this.inlineOnly = true
        }
    }

    /**
     * 当前是否使用独立 worker（线程或子进程）。
     *
     * @returns 是否启用
     */
    get usingWorkers(): boolean {
        return !this.inlineOnly
    }

    /**
     * worker 池并发上限。
     *
     * @returns 并发数
     */
    get concurrency(): number {
        return this.size
    }

    /**
     * 提交任务并等待结果。
     *
     * `signal` 已取消时立即拒绝；排队中的任务取消后从队列移除并拒绝，
     * 避免取消后仍在后台消费 CPU；在途任务取消后结果被丢弃，不再兑现 Promise。
     *
     * @param task 计算任务
     * @param signal 取消信号
     * @returns 任务结果
     */
    run<T>(task: ComputeTask, signal?: AbortSignal): Promise<T> {
        if (this.closed) {
            return Promise.reject(new Error('计算线程池已关闭'))
        }
        if (signal?.aborted === true) {
            return Promise.reject(new Error('计算任务已取消'))
        }
        return new Promise<T>((resolve, reject) => {
            this.counter += 1
            let settled = false
            const job: PendingJob = {
                id: this.counter,
                task,
                resolve: (value: unknown) => finish(true, value),
                reject: (reason: unknown) => finish(false, reason),
                signal,
                aborted: false,
            }

            /**
             * 结算任务并解绑取消监听，重复结算直接忽略。
             *
             * @param ok 是否成功
             * @param value 结果或原因
             * @returns 无
             */
            const finish = (ok: boolean, value: unknown): void => {
                if (settled) {
                    return
                }
                settled = true
                signal?.removeEventListener('abort', onAbort)
                if (ok) {
                    resolve(value as T)
                } else {
                    reject(value)
                }
            }

            /**
             * 取消回调：队列中的任务立即移除，在途任务只拒绝不改 worker 状态。
             *
             * @returns 无
             */
            const onAbort = (): void => {
                if (job.aborted) {
                    return
                }
                job.aborted = true
                const index = this.queue.indexOf(job)
                if (index >= 0) {
                    this.queue.splice(index, 1)
                }
                finish(false, new Error('计算任务已取消'))
            }

            signal?.addEventListener('abort', onAbort, { once: true })
            this.queue.push(job)
            this.pump()
        })
    }

    /**
     * 关闭池并拒绝剩余任务。
     *
     * @returns 无
     */
    async close(): Promise<void> {
        this.closed = true
        for (const job of this.queue.splice(0)) {
            job.reject(new Error('计算线程池已关闭'))
        }
        await Promise.all(
            this.slots.map(async (slot) => {
                slot.job?.reject(new Error('计算线程池已关闭'))
                slot.job = null
                await slot.worker.terminate()
            }),
        )
        this.slots.length = 0
    }

    /**
     * 调度队列：优先分配空闲 worker，必要时创建新 worker。
     *
     * @returns 无
     */
    /** 最近一次窗口期内 worker 崩溃的时间戳；短时间内连续崩溃才退化为主线程内联。 */
    private workerDeaths: number[] = []

    /** 崩溃熔断窗口与阈值：60 秒内连续 3 次死亡视为环境不支持 worker。 */
    private static readonly crashWindowMs = 60_000
    private static readonly maxDeathsInWindow = 3

    /**
     * 记录一次 worker 死亡并判断是否应熔断。
     *
     * @returns 是否退化为主线程内联
     */
    private shouldFallbackAfterDeath(): boolean {
        const now = Date.now()
        this.workerDeaths = this.workerDeaths.filter((at) => now - at < ComputePool.crashWindowMs)
        this.workerDeaths.push(now)
        return this.workerDeaths.length >= ComputePool.maxDeathsInWindow
    }

    private pump(): void {
        if (this.inlineOnly) {
            this.pumpInline()
            return
        }
        while (this.queue.length > 0) {
            let slot: WorkerSlot | undefined | null = this.slots.find((entry) => entry.job === null)
            if (!slot) {
                if (this.slots.length >= this.size) {
                    return
                }
                slot = this.createSlot()
                if (!slot) {
                    this.inlineOnly = true
                    this.pumpInline()
                    return
                }
            }
            const job = this.queue.shift()
            if (!job) {
                return
            }
            if (job.aborted) {
                continue
            }
            this.dispatch(slot, job)
        }
    }

    /**
     * 主线程回退调度，按并发上限限制。
     *
     * @returns 无
     */
    private pumpInline(): void {
        while (this.inlineJobs < this.size && this.queue.length > 0) {
            const job = this.queue.shift()
            if (!job) {
                return
            }
            if (job.aborted) {
                continue
            }
            this.inlineJobs += 1
            void this.inline(job.task)
                .then(job.resolve)
                .catch(job.reject)
                .finally(() => {
                    this.inlineJobs -= 1
                    this.pumpInline()
                })
        }
    }

    /**
     * 创建一个 worker 槽位。
     *
     * @returns 槽位；创建失败返回 null
     */
    private createSlot(): WorkerSlot | null {
        if (!this.workerPath) {
            return null
        }
        try {
            const worker = this.spawnWorker(this.workerPath)
            const slot: WorkerSlot = { worker, job: null }
            worker.onResult((message) => {
                const job = slot.job
                if (!job) {
                    return
                }
                slot.job = null
                const payload = message as { ok?: boolean; result?: unknown; error?: string }
                if (payload.ok === true) {
                    job.resolve(payload.result)
                } else {
                    job.reject(new Error(payload.error ?? `${this.label}任务失败`))
                }
                this.pump()
            })
            worker.onDead((reason) => {
                slot.job?.reject(reason)
                slot.job = null
                const index = this.slots.indexOf(slot)
                if (index >= 0) {
                    this.slots.splice(index, 1)
                }
                // 偶发崩溃/被杀时重建 worker 继续处理队列；短时间内连续死亡才熔断回退主线程。
                if (this.closed || this.shouldFallbackAfterDeath()) {
                    this.inlineOnly = true
                    this.pumpInline()
                    return
                }
                this.pump()
            })
            this.slots.push(slot)
            return slot
        } catch {
            return null
        }
    }

    /**
     * 把任务投递给指定槽位。
     *
     * @param slot 槽位
     * @param job 任务
     * @returns 无
     */
    private dispatch(slot: WorkerSlot, job: PendingJob): void {
        slot.job = job
        try {
            // 在途任务被取消后不再投递，直接释放槽位。
            if (job.aborted) {
                slot.job = null
                this.pump()
                return
            }
            slot.worker.post({ task: job.task })
        } catch (error) {
            slot.job = null
            job.reject(error)
            this.pump()
        }
    }
}

/**
 * 创建计算 worker 池。
 *
 * @param options 池参数
 * @returns 池实例
 */
export function createComputePool(options: ComputePoolOptions): ComputePool {
    return new ComputePool(options)
}
