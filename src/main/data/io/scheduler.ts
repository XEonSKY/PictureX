import { getActiveDeviceProfile, type DeviceProfile } from './device-profile'

/** 调度优先级：交互 > 预取 > 批处理 > 维护。 */
export type IoPriority = 'interactive' | 'prefetch' | 'batch' | 'maintenance'

/** 调度任务运行参数。 */
export interface IoTaskOptions {
    /** 取消信号；排队中取消会立即拒绝 */
    readonly signal?: AbortSignal
}

/** 单个优先级的操作级预算窗口：窗口内最多启动多少次任务。 */
export interface IoBudgetWindow {
    /** 预算窗口长度（毫秒） */
    readonly windowMs: number
    /** 窗口内允许启动的操作数上限 */
    readonly maxOperations: number
}

/** 操作级预算的诊断快照。 */
export interface IoBudgetSnapshot extends IoBudgetWindow {
    /** 当前窗口已启动的操作数 */
    readonly used: number
    /** 因预算耗尽被推迟的启动次数（超限计数） */
    readonly exceeded: number
    /** 当前窗口剩余毫秒 */
    readonly windowRemainingMs: number
}

/** 调度器可选预算覆盖；未提供的优先级使用默认窗口。 */
export type IoBudgetOverrides = Partial<Record<IoPriority, Partial<IoBudgetWindow>>>

/**
 * 各优先级的默认操作级 I/O 预算。
 *
 * 交互（滚动/查看器）按一帧窗口限流，后台批处理与维护按 100ms 窗口限流，
 * 避免一次大批量任务在同一瞬间打满设备队列；超限任务排队等待下一窗口，不丢弃。
 */
const defaultBudgets: Record<IoPriority, IoBudgetWindow> = {
    interactive: { windowMs: 16, maxOperations: 16 },
    prefetch: { windowMs: 50, maxOperations: 12 },
    batch: { windowMs: 100, maxOperations: 8 },
    maintenance: { windowMs: 100, maxOperations: 4 },
}

interface IoBudgetState {
    windowStart: number
    used: number
    exceeded: number
}

interface IoJob {
    readonly priority: IoPriority
    readonly task: () => Promise<unknown>
    readonly resolve: (value: unknown) => void
    readonly reject: (reason: unknown) => void
    readonly signal?: AbortSignal
    onAbort?: () => void
}

const priorityRank: Record<IoPriority, number> = {
    interactive: 0,
    prefetch: 1,
    batch: 2,
    maintenance: 3,
}

/**
 * 统一 I/O 任务调度器：按优先级并发位与前台活动让路。
 *
 * 约束：交互任务始终可运行；前台忙时预取/批处理降到 1 路，维护任务暂停；
 * 取消信号只阻止尚未开始的任务，不强行收回已运行任务。
 */
export class IoTaskScheduler {
    private readonly queues: Record<IoPriority, IoJob[]> = {
        interactive: [],
        prefetch: [],
        batch: [],
        maintenance: [],
    }
    private readonly running: Record<IoPriority, number> = {
        interactive: 0,
        prefetch: 0,
        batch: 0,
        maintenance: 0,
    }
    private foregroundBusy = false
    private paused = false
    private readonly limits: Record<IoPriority, number>
    private readonly budgets: Record<IoPriority, IoBudgetWindow>
    private readonly budgetStates: Record<IoPriority, IoBudgetState> = {
        interactive: { windowStart: 0, used: 0, exceeded: 0 },
        prefetch: { windowStart: 0, used: 0, exceeded: 0 },
        batch: { windowStart: 0, used: 0, exceeded: 0 },
        maintenance: { windowStart: 0, used: 0, exceeded: 0 },
    }
    /** 预算窗口重置后唤醒队列的定时器；只在确有任务被预算挡住时存在。 */
    private budgetTimer: ReturnType<typeof setTimeout> | null = null
    private budgetTimerAt = 0

    /**
     * 创建调度器。
     *
     * @param profile 介质配置
     * @param budgetOverrides 可选的各优先级预算窗口覆盖
     */
    constructor(profile: DeviceProfile, budgetOverrides: IoBudgetOverrides = {}) {
        this.limits = {
            interactive: Math.max(2, profile.readConcurrency),
            prefetch: Math.max(1, profile.readConcurrency),
            batch: Math.max(1, profile.analysisConcurrency),
            maintenance: 1,
        }
        this.budgets = {
            interactive: { ...defaultBudgets.interactive, ...budgetOverrides.interactive },
            prefetch: { ...defaultBudgets.prefetch, ...budgetOverrides.prefetch },
            batch: { ...defaultBudgets.batch, ...budgetOverrides.batch },
            maintenance: { ...defaultBudgets.maintenance, ...budgetOverrides.maintenance },
        }
    }

    /**
     * 提交任务；同一优先级的任务按提交顺序运行。
     *
     * @param priority 优先级
     * @param task 任务
     * @param options 取消选项
     * @returns 任务结果
     */
    schedule<T>(
        priority: IoPriority,
        task: () => Promise<T>,
        options: IoTaskOptions = {},
    ): Promise<T> {
        if (options.signal?.aborted === true) {
            return Promise.reject(new Error('I/O 任务已取消'))
        }
        return new Promise<T>((resolve, reject) => {
            const job: IoJob = {
                priority,
                task: task as () => Promise<unknown>,
                resolve: resolve as (value: unknown) => void,
                reject,
                signal: options.signal,
            }
            if (options.signal !== undefined) {
                const onAbort = (): void => {
                    const queue = this.queues[priority]
                    const index = queue.indexOf(job)
                    if (index >= 0) {
                        queue.splice(index, 1)
                        reject(new Error('I/O 任务已取消'))
                    }
                }
                job.onAbort = onAbort
                options.signal.addEventListener('abort', onAbort, { once: true })
            }
            this.queues[priority].push(job)
            this.pump()
        })
    }

    /**
     * 设置前台是否正忙（滚动/输入/查看器打开）；忙时后台让路。
     *
     * @param busy 是否忙
     * @returns 无
     */
    setForegroundBusy(busy: boolean): void {
        this.foregroundBusy = busy
        this.pump()
    }

    /**
     * 暂停/恢复后台队列；交互队列不受影响。
     *
     * @param paused 是否暂停
     * @returns 无
     */
    setPaused(paused: boolean): void {
        this.paused = paused
        this.pump()
    }

    /**
     * 读取当前排队与运行数量，供诊断与测试。
     *
     * @returns 各优先级计数快照
     */
    snapshot(): Record<IoPriority, { queued: number; running: number }> {
        return {
            interactive: {
                queued: this.queues.interactive.length,
                running: this.running.interactive,
            },
            prefetch: { queued: this.queues.prefetch.length, running: this.running.prefetch },
            batch: { queued: this.queues.batch.length, running: this.running.batch },
            maintenance: {
                queued: this.queues.maintenance.length,
                running: this.running.maintenance,
            },
        }
    }

    /**
     * 读取各优先级操作级预算的使用与超限快照，供诊断与 perf 指标导出。
     *
     * @param now 当前单调时钟毫秒；默认 performance.now()
     * @returns 各优先级的预算快照
     */
    budgetSnapshot(now: number = performance.now()): Record<IoPriority, IoBudgetSnapshot> {
        const read = (priority: IoPriority): IoBudgetSnapshot => {
            const budget = this.budgets[priority]
            const state = this.budgetStates[priority]
            const elapsed = now - state.windowStart
            const used = elapsed >= budget.windowMs ? 0 : state.used
            const remaining =
                elapsed >= budget.windowMs ? 0 : Math.max(0, budget.windowMs - elapsed)
            return {
                windowMs: budget.windowMs,
                maxOperations: budget.maxOperations,
                used,
                exceeded: state.exceeded,
                windowRemainingMs: remaining,
            }
        }
        return {
            interactive: read('interactive'),
            prefetch: read('prefetch'),
            batch: read('batch'),
            maintenance: read('maintenance'),
        }
    }

    /**
     * 尝试消耗一次预算；返回 false 时记录超限并安排窗口重置后继续调度。
     *
     * @param priority 优先级
     * @param now 当前单调时钟毫秒
     * @returns 是否允许启动
     */
    private tryConsumeBudget(priority: IoPriority, now: number): boolean {
        const budget = this.budgets[priority]
        const state = this.budgetStates[priority]
        if (now - state.windowStart >= budget.windowMs) {
            state.windowStart = now
            state.used = 0
        }
        if (state.used >= budget.maxOperations) {
            state.exceeded += 1
            this.armBudgetTimer(state.windowStart + budget.windowMs, now)
            return false
        }
        state.used += 1
        return true
    }

    /**
     * 安排一次窗口重置后的补泵；只保留最早的唤醒时间。
     *
     * @param wakeAt 唤醒时刻（单调时钟）
     * @param now 当前单调时钟毫秒
     * @returns 无
     */
    private armBudgetTimer(wakeAt: number, now: number): void {
        if (this.budgetTimer !== null && this.budgetTimerAt <= wakeAt) {
            return
        }
        if (this.budgetTimer !== null) {
            clearTimeout(this.budgetTimer)
        }
        this.budgetTimerAt = wakeAt
        this.budgetTimer = setTimeout(
            () => {
                this.budgetTimer = null
                this.budgetTimerAt = 0
                this.pump()
            },
            Math.max(1, Math.ceil(wakeAt - now)),
        )
    }

    /**
     * 尝试启动可运行的任务。
     *
     * @returns 无
     */
    private pump(): void {
        const priorities: IoPriority[] = ['interactive', 'prefetch', 'batch', 'maintenance']
        priorities.sort((left, right) => priorityRank[left] - priorityRank[right])
        const now = performance.now()
        for (const priority of priorities) {
            if (priority !== 'interactive' && this.paused) {
                continue
            }
            while (this.queues[priority].length > 0) {
                const limit = this.limitFor(priority)
                if (this.running[priority] >= limit) {
                    break
                }
                const next = this.queues[priority][0]
                if (!next) {
                    break
                }
                if (next.signal?.aborted === true) {
                    this.queues[priority].shift()
                    this.rejectQueued(next)
                    continue
                }
                if (!this.tryConsumeBudget(priority, now)) {
                    break
                }
                const job = this.queues[priority].shift()
                if (!job) {
                    break
                }
                this.start(job)
            }
        }
    }

    /**
     * 计算某优先级当前可用并发。
     *
     * @param priority 优先级
     * @returns 并发上限
     */
    private limitFor(priority: IoPriority): number {
        if (!this.foregroundBusy || priority === 'interactive') {
            return this.limits[priority]
        }
        if (priority === 'maintenance') {
            return 0
        }
        return 1
    }

    /**
     * 启动单个任务并回收并发位。
     *
     * @param job 任务
     * @returns 无
     */
    private start(job: IoJob): void {
        this.running[job.priority] += 1
        const finish = (ok: boolean, value: unknown): void => {
            if (job.signal !== undefined && job.onAbort !== undefined) {
                job.signal.removeEventListener('abort', job.onAbort)
            }
            this.running[job.priority] -= 1
            if (ok) {
                job.resolve(value)
            } else {
                job.reject(value)
            }
            this.pump()
        }
        void job.task().then(
            (value) => {
                finish(true, value)
            },
            (error: unknown) => {
                finish(false, error)
            },
        )
    }

    /**
     * 拒绝已取消的排队任务。
     *
     * @param job 任务
     * @returns 无
     */
    private rejectQueued(job: IoJob): void {
        if (job.signal !== undefined && job.onAbort !== undefined) {
            job.signal.removeEventListener('abort', job.onAbort)
        }
        job.reject(new Error('I/O 任务已取消'))
    }
}

/**
 * 按 pack 内偏移排序后顺序读取，降低 HDD 的随机寻道与交错读。
 *
 * @param entries 待读条目
 * @param read 单条读取函数
 * @returns 与输入同序的结果
 */
export async function readOrderedByOffset<T extends { offset: number }, R>(
    entries: readonly T[],
    read: (entry: T) => Promise<R>,
): Promise<R[]> {
    const indexed = entries.map((entry, index) => ({ entry, index }))
    indexed.sort((left, right) => left.entry.offset - right.entry.offset)
    const results = new Array<R>(entries.length)
    for (const { entry, index } of indexed) {
        results[index] = await read(entry)
    }
    return results
}

/** 进程级共享调度器：按当前介质配置创建，介质降级/切换时重建。 */
let sharedScheduler: { kind: DeviceProfile['kind']; scheduler: IoTaskScheduler } | null = null

/**
 * 读取进程级共享调度器；活动介质配置变化时重建以应用新的并发位。
 *
 * @returns 共享调度器
 */
export function getIoTaskScheduler(): IoTaskScheduler {
    const profile = getActiveDeviceProfile()
    if (sharedScheduler === null || sharedScheduler.kind !== profile.kind) {
        sharedScheduler = { kind: profile.kind, scheduler: new IoTaskScheduler(profile) }
    }
    return sharedScheduler.scheduler
}

/**
 * 在共享调度器的操作级预算内执行一段 I/O 任务。
 *
 * @typeParam T 任务返回值
 * @param priority 优先级
 * @param task 任务
 * @param options 取消选项
 * @returns 任务结果
 */
export function runWithIoBudget<T>(
    priority: IoPriority,
    task: () => Promise<T>,
    options: IoTaskOptions = {},
): Promise<T> {
    return getIoTaskScheduler().schedule(priority, task, options)
}

/**
 * 导出共享调度器的预算诊断快照，供 perf 指标与诊断路由读取。
 *
 * @returns 各优先级的预算快照
 */
export function ioBudgetSnapshot(): Record<IoPriority, IoBudgetSnapshot> {
    return getIoTaskScheduler().budgetSnapshot()
}
