import type { ComputePoolLike, ComputeTask } from '../data/jobs/compute-pool'

/** 排队中的全局预算任务。 */
interface BudgetWaiter {
    readonly run: () => void
    readonly reject: (error: unknown) => void
    readonly signal?: AbortSignal
    onAbort?: () => void
}

/** 全局限额快照。 */
export interface ComputeBudgetSnapshot {
    /** 在途任务数 */
    readonly active: number
    /** 等待预算的任务数 */
    readonly queued: number
    /** 总并发上限 */
    readonly limit: number
}

/**
 * 跨哈希/分析/编码/查询池的共享并发预算。
 *
 * 各 worker 池仍负责线程/进程槽位；本类只保证所有池同时运行的计算任务总数
 * 不超过 `cores - 1`，避免多个独立池相乘把 CPU 与内存打满。
 */
export class ComputeBudget {
    private active = 0
    private readonly queue: BudgetWaiter[] = []
    private readonly limit: number

    /**
     * @param limit 全局并发上限（至少 1）
     */
    constructor(limit: number) {
        this.limit = Math.max(1, Math.floor(limit))
    }

    /**
     * 在预算内运行任务；排队中取消会立即释放等待者并拒绝。
     *
     * @typeParam T 返回值类型
     * @param task 实际计算函数
     * @param signal 取消信号
     * @returns 任务结果
     */
    run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        if (signal?.aborted === true) {
            return Promise.reject(new Error('计算预算任务已取消'))
        }
        return new Promise<T>((resolve, reject) => {
            const waiter: BudgetWaiter = {
                run: () => {
                    this.active += 1
                    void task().then(
                        (value) => {
                            this.release()
                            resolve(value)
                        },
                        (error: unknown) => {
                            this.release()
                            reject(error)
                        },
                    )
                },
                reject,
                signal,
            }
            if (signal !== undefined) {
                const onAbort = (): void => {
                    const index = this.queue.indexOf(waiter)
                    if (index >= 0) {
                        this.queue.splice(index, 1)
                        reject(new Error('计算预算任务已取消'))
                    }
                }
                waiter.onAbort = onAbort
                signal.addEventListener('abort', onAbort, { once: true })
            }
            this.queue.push(waiter)
            this.pump()
        })
    }

    /** 读取预算快照，供诊断/测试。 */
    snapshot(): ComputeBudgetSnapshot {
        return { active: this.active, queued: this.queue.length, limit: this.limit }
    }

    /** 释放一个并发位并唤醒下一个等待者。 */
    private release(): void {
        this.active = Math.max(0, this.active - 1)
        this.pump()
    }

    /** 按提交顺序启动可运行任务。 */
    private pump(): void {
        while (this.active < this.limit && this.queue.length > 0) {
            const waiter = this.queue.shift()
            if (waiter === undefined) {
                return
            }
            if (waiter.signal?.aborted === true) {
                waiter.reject(new Error('计算预算任务已取消'))
                continue
            }
            if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
                waiter.signal.removeEventListener('abort', waiter.onAbort)
            }
            waiter.run()
        }
    }
}

/**
 * 用共享预算包装任一计算池，保持 ComputePoolLike 接口不变。
 *
 * @param pool 原生计算池
 * @param budget 共享预算
 * @returns 带预算的计算池代理
 */
export function withComputeBudget(pool: ComputePoolLike, budget: ComputeBudget): ComputePoolLike {
    return {
        get concurrency(): number {
            return pool.concurrency
        },
        run: <T>(task: ComputeTask, signal?: AbortSignal): Promise<T> =>
            budget.run(() => pool.run<T>(task, signal), signal),
        close: () => pool.close(),
    }
}
