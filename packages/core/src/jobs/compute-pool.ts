import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

/** 计算任务描述。 */
export interface ComputeTask {
    /** 任务种类 */
    readonly kind: 'hash' | 'analyze'
    /** 任务载荷，需可结构化克隆 */
    readonly payload: Record<string, unknown>
}

/** 内联回退实现。 */
export type InlineCompute = (task: ComputeTask) => Promise<unknown>

/** 线程池参数。 */
export interface ComputePoolOptions {
    /** 最大并发线程数 */
    readonly size: number
    /** 构建产物中的 worker 文件名，如 `hash-worker.js` */
    readonly workerFile: string
    /** worker 不可用时的主线程回退实现 */
    readonly inline: InlineCompute
    /** 日志标签 */
    readonly label: string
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

/** 线程槽位。 */
interface WorkerSlot {
    readonly worker: Worker
    job: PendingJob | null
}

/**
 * 解析构建产物中的 worker 路径。
 *
 * 开发阶段与打包后 worker 与引擎入口位于同一目录；测试环境中不存在
 * worker 文件时返回 null，调用方自动退回主线程执行。
 *
 * @param file worker 文件名
 * @returns 绝对路径或 null
 */
function resolveWorkerPath(file: string): string | null {
    try {
        const directory =
            typeof __dirname === 'string' ? __dirname : fileURLToPath(new URL('.', import.meta.url))
        const candidate = join(directory, file)
        const unpacked = candidate.split('app.asar').join('app.asar.unpacked')
        if (unpacked !== candidate && existsSync(unpacked)) {
            return unpacked
        }
        return existsSync(candidate) ? candidate : null
    } catch {
        return null
    }
}

/**
 * 计算线程池：把哈希与图像分析放到 worker_threads，避免阻塞引擎事件循环。
 *
 * worker 不可用（测试环境或打包异常）时自动降级为主线程内联执行。
 */
export class ComputePool {
    private readonly size: number
    private readonly inline: InlineCompute
    private readonly label: string
    private readonly workerPath: string | null
    private readonly queue: PendingJob[] = []
    private readonly slots: WorkerSlot[] = []
    private inlineJobs = 0
    private inlineOnly = false
    private closed = false
    private counter = 0

    /**
     * 创建线程池。
     *
     * @param options 线程池参数
     */
    constructor(options: ComputePoolOptions) {
        this.size = Math.max(1, Math.floor(options.size))
        this.inline = options.inline
        this.label = options.label
        this.workerPath = resolveWorkerPath(options.workerFile)
        if (!this.workerPath) {
            this.inlineOnly = true
        }
    }

    /**
     * 当前是否使用 worker 线程。
     *
     * @returns 是否启用线程
     */
    get usingWorkers(): boolean {
        return !this.inlineOnly
    }

    /**
     * 线程池并发上限。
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
     * 关闭线程池并拒绝剩余任务。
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
     * 调度队列：优先分配空闲线程，必要时创建新线程。
     *
     * @returns 无
     */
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
     * 主线程回退调度，按线程数限制并发。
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
     * 创建 worker 线程。
     *
     * @returns 线程槽位；创建失败返回 null
     */
    private createSlot(): WorkerSlot | null {
        if (!this.workerPath) {
            return null
        }
        try {
            const worker = new Worker(this.workerPath)
            const slot: WorkerSlot = { worker, job: null }
            worker.on('message', (message: unknown) => {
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
            const fail = (reason: unknown): void => {
                slot.job?.reject(reason)
                slot.job = null
                const index = this.slots.indexOf(slot)
                if (index >= 0) {
                    this.slots.splice(index, 1)
                }
                this.inlineOnly = true
                this.pumpInline()
            }
            worker.on('error', fail)
            worker.on('exit', (code) => {
                if (code !== 0) {
                    fail(new Error(`${this.label}线程已退出`))
                }
            })
            this.slots.push(slot)
            return slot
        } catch {
            return null
        }
    }

    /**
     * 把任务投递给指定线程。
     *
     * @param slot 线程槽位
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
            slot.worker.postMessage({ task: job.task })
        } catch (error) {
            slot.job = null
            job.reject(error)
            this.pump()
        }
    }
}

/**
 * 创建计算线程池。
 *
 * @param options 线程池参数
 * @returns 线程池实例
 */
export function createComputePool(options: ComputePoolOptions): ComputePool {
    return new ComputePool(options)
}
