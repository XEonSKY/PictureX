/**
 * 引擎侧远程计算池：把哈希/图像分析任务经 MessagePort 发给主进程，
 * 由主进程用 Electron `utilityProcess` 计算。主进程不可用（worker 文件缺失、fork 失败）
 * 时自动退回本引擎内的 worker_threads 池，保证导入与分析不中断。
 */
import type { ComputePoolLike, ComputeTask } from './compute-pool'

/** 引擎与主进程之间的最小消息通道。 */
export interface RemoteComputeTransport {
    /** 发送一条消息 */
    post: (message: unknown) => void
    /** 注册消息回调 */
    onMessage: (handler: (message: unknown) => void) => void
}

/** 主进程回传的计算结果消息。 */
interface ComputeResultMessage {
    readonly kind: 'compute-result'
    readonly pool: 'hash' | 'analyze'
    readonly id: number
    readonly ok: boolean
    readonly result?: unknown
    readonly error?: string
    readonly unavailable?: boolean
}

/** 远程池参数。 */
export interface RemoteComputePoolOptions {
    /** 任务池种类 */
    readonly pool: 'hash' | 'analyze'
    /** 并发上限（用于对上层暴露 capacity） */
    readonly size: number
    /** 日志标签 */
    readonly label: string
    /** 与主进程的通道 */
    readonly transport: RemoteComputeTransport
    /** 远程不可用时的本地回退池工厂 */
    readonly fallback: () => ComputePoolLike
}

/** 待结算的远程任务。 */
interface PendingRemoteJob {
    readonly task: ComputeTask
    readonly signal?: AbortSignal
    readonly resolve: (value: unknown) => void
    readonly reject: (reason: unknown) => void
    readonly onAbort: () => void
}

/**
 * 创建给主进程引擎用的远程计算传输适配器。
 *
 * @param port 具有 postMessage 与 on('message', event => event.data) 的消息端口
 * @returns 远程计算传输
 */
export function createRemoteComputeTransport(port: {
    postMessage: (message: unknown) => void
    on: (event: 'message', listener: (event: { data: unknown }) => void) => void
}): RemoteComputeTransport {
    return {
        post: (message) => {
            port.postMessage(message)
        },
        onMessage: (handler) => {
            port.on('message', (event) => {
                handler(event.data)
            })
        },
    }
}

/**
 * 引擎侧远程计算池。
 */
export class RemoteComputePool implements ComputePoolLike {
    private readonly pool: 'hash' | 'analyze'
    private readonly size: number
    private readonly transport: RemoteComputeTransport
    private readonly fallback: () => ComputePoolLike
    private readonly pending = new Map<number, PendingRemoteJob>()
    private fallbackPool: ComputePoolLike | null = null
    private remoteDisabled = false
    private closed = false
    private counter = 0

    /**
     * 创建远程计算池。
     *
     * @param options 远程池参数
     */
    constructor(options: RemoteComputePoolOptions) {
        this.pool = options.pool
        this.size = options.size
        this.transport = options.transport
        this.fallback = options.fallback
        this.transport.onMessage((message) => {
            this.handleMessage(message)
        })
    }

    /**
     * 对上层暴露的并发上限。
     *
     * @returns 并发数
     */
    get concurrency(): number {
        return this.size
    }

    /**
     * 提交计算任务。
     *
     * @typeParam T 结果类型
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
        if (this.remoteDisabled) {
            return this.useFallback().run<T>(task, signal)
        }
        this.counter += 1
        const id = this.counter
        return new Promise<T>((resolve, reject) => {
            const onAbort = (): void => {
                const entry = this.pending.get(id)
                if (!entry) {
                    return
                }
                this.pending.delete(id)
                signal?.removeEventListener('abort', onAbort)
                this.transport.post({ kind: 'compute-cancel', pool: this.pool, id })
                reject(new Error('计算任务已取消'))
            }
            this.pending.set(id, {
                task,
                signal,
                resolve: (value) => resolve(value as T),
                reject,
                onAbort,
            })
            signal?.addEventListener('abort', onAbort, { once: true })
            try {
                this.transport.post({ kind: 'compute-run', pool: this.pool, id, task })
            } catch {
                this.pending.delete(id)
                signal?.removeEventListener('abort', onAbort)
                this.remoteDisabled = true
                this.useFallback().run<T>(task, signal).then(resolve, reject)
            }
        })
    }

    /**
     * 关闭远程池并拒绝全部在途任务。
     *
     * @returns 无
     */
    async close(): Promise<void> {
        this.closed = true
        for (const entry of this.pending.values()) {
            entry.signal?.removeEventListener('abort', entry.onAbort)
            entry.reject(new Error('计算线程池已关闭'))
        }
        this.pending.clear()
        this.transport.post({ kind: 'compute-close', pool: this.pool })
        if (this.fallbackPool) {
            await this.fallbackPool.close()
        }
    }

    /**
     * 延迟创建本地回退池（与引擎原生 worker_threads 池同配置）。
     *
     * @returns 本地计算池
     */
    private useFallback(): ComputePoolLike {
        this.fallbackPool ??= this.fallback()
        return this.fallbackPool
    }

    /**
     * 处理主进程回传的结果或不可用通知。
     *
     * @param message 原始消息
     * @returns 无
     */
    private handleMessage(message: unknown): void {
        const value = message as Partial<ComputeResultMessage> | undefined
        if (
            value?.kind !== 'compute-result' ||
            value.pool !== this.pool ||
            typeof value.id !== 'number'
        ) {
            return
        }
        const entry = this.pending.get(value.id)
        if (!entry) {
            return
        }
        this.pending.delete(value.id)
        entry.signal?.removeEventListener('abort', entry.onAbort)
        if (value.ok === true) {
            entry.resolve(value.result)
            return
        }
        if (value.unavailable === true) {
            // 主进程无法启动 utilityProcess（例如 worker 文件缺失）：切换本地回退并重跑。
            this.remoteDisabled = true
            this.useFallback().run(entry.task, entry.signal).then(entry.resolve, entry.reject)
            return
        }
        entry.reject(new Error(value.error ?? '计算任务失败'))
    }
}
