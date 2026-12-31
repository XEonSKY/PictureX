/**
 * 可取消的缩略图生成并发闸。
 *
 * 网格滚动时浏览器会瞬间发起整屏缩略图请求；并发解码必须受限，
 * 且已经离开视口、仍在排队的请求要能被取消，不能继续占用后续生成名额。
 */

/** 等待期间请求被取消时抛出。 */
export class ThumbQueueAbortedError extends Error {
    constructor() {
        super('缩略图生成任务已取消')
        this.name = 'ThumbQueueAbortedError'
    }
}

/** 等待队列达到上限时抛出。 */
export class ThumbQueueBusyError extends Error {
    constructor() {
        super('缩略图生成队列繁忙，请稍后重试')
        this.name = 'ThumbQueueBusyError'
    }
}

/** 队列中的等待者。 */
interface QueueWaiter {
    /** 获得名额后放行任务 */
    readonly grant: () => void
    /** 请求取消信号 */
    readonly signal?: AbortSignal
    /** 移除取消监听 */
    cleanup: () => void
}

/** 限制并发且支持 AbortSignal 清理排队任务的队列。 */
export class ThumbSlotQueue {
    /** 当前占用名额的任务数 */
    private active = 0
    /** 等待名额的任务；按先入先出调度 */
    private readonly waiters: QueueWaiter[] = []
    /** 最大并发数 */
    private readonly maxConcurrent: number
    /** 最大等待数 */
    private readonly maxPending: number

    /**
     * 创建并发闸。
     *
     * @param maxConcurrent 最大并发数
     * @param maxPending 最大等待数
     */
    constructor(maxConcurrent: number, maxPending: number) {
        this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent))
        this.maxPending = Math.max(0, Math.floor(maxPending))
    }

    /** 当前正在执行的任务数。 */
    get activeCount(): number {
        return this.active
    }

    /** 当前排队任务数。 */
    get pendingCount(): number {
        return this.waiters.length
    }

    /**
     * 在并发限制内执行任务；排队期间收到 abort 会立即出队并拒绝。
     *
     * @typeParam T 任务返回值
     * @param task 实际生成任务
     * @param signal 请求取消信号
     * @returns 任务结果
     * @throws {ThumbQueueAbortedError} 排队或执行前收到取消
     * @throws {ThumbQueueBusyError} 等待队列已满
     */
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        if (signal?.aborted) {
            throw new ThumbQueueAbortedError()
        }
        if (this.active >= this.maxConcurrent) {
            if (this.waiters.length >= this.maxPending) {
                throw new ThumbQueueBusyError()
            }
            await new Promise<void>((resolve, reject) => {
                const waiter: QueueWaiter = {
                    grant: resolve,
                    ...(signal === undefined ? {} : { signal }),
                    cleanup: () => undefined,
                }
                const onAbort = (): void => {
                    const index = this.waiters.indexOf(waiter)
                    if (index >= 0) {
                        this.waiters.splice(index, 1)
                    }
                    reject(new ThumbQueueAbortedError())
                }
                waiter.cleanup = () => signal?.removeEventListener('abort', onAbort)
                signal?.addEventListener('abort', onAbort, { once: true })
                this.waiters.push(waiter)
            })
        } else {
            this.active += 1
        }
        try {
            if (signal?.aborted) {
                throw new ThumbQueueAbortedError()
            }
            return await task()
        } finally {
            this.release()
        }
    }

    /** 释放名额；跳过已取消的等待者，把名额直接交给下一个有效任务。 */
    private release(): void {
        for (;;) {
            const next = this.waiters.shift()
            if (!next) {
                this.active -= 1
                return
            }
            next.cleanup()
            if (next.signal?.aborted) {
                continue
            }
            next.grant()
            return
        }
    }
}
