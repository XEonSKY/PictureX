import { randomBytes } from 'node:crypto'
import { fromUnixSeconds, toUnixSeconds } from '../util/time'
import type { TaskStatus, TaskSummary } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'

/** 任务事件。 */
export interface TaskEvent {
    /** 事件序号 */
    readonly seq: number
    /** 事件类型 */
    readonly type: 'task.progress' | 'task.status'
    /** 任务 ID */
    readonly taskId: string
    /** 任务类型（如 import / pixiv-sync / pixiv-fill），供订阅方按类型过滤事件（PIX-19） */
    readonly taskType: string
    /** 任务状态 */
    readonly status: TaskStatus
    /** 已完成数量 */
    readonly completed: number
    /** 总数量 */
    readonly total: number
    /** 当前处理条目的展示名（作品号或文件名）；未设置时为 null */
    readonly current?: string | null
}

/** 创建任务参数。 */
export interface CreateTaskInput {
    /** 任务类型 */
    readonly type: string
    /** 关联相册 */
    readonly albumId?: number | null
    /** 任务载荷 */
    readonly payload?: Record<string, unknown>
    /** 指定任务 ID，缺省随机生成 */
    readonly id?: string
}

/** 任务列表过滤。 */
export interface ListTasksFilter {
    /** 状态过滤 */
    readonly status?: TaskStatus
    /** 相册过滤 */
    readonly albumId?: number
    /** 返回上限，默认 50 */
    readonly limit?: number
    /** `创建时间:ID` 游标 */
    readonly cursor?: string
}

/** 任务中心参数。 */
export interface TaskCenterOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 事件回调 */
    readonly events?: (event: TaskEvent) => void
    /** 可注入时钟，便于测试 */
    readonly now?: () => number
    /** 进度写库与广播窗口毫秒，默认 250（最多 4 次/秒，终态立即） */
    readonly progressIntervalMs?: number
}

/** 当前条目展示名的最大长度，与任务契约保持一致。 */
const MAX_CURRENT_LENGTH = 200

/** 终态集合。 */
const terminalStatuses = new Set<TaskStatus>([
    'completed',
    'partial',
    'failed',
    'cancelled',
    'interrupted',
])

/**
 * 判断任务状态是否为终态。
 *
 * 终态任务不再接受进度与状态写入，调用方可据此跳过收尾。
 *
 * @param status 任务状态
 * @returns 是否终态
 */
export function isTerminalTaskStatus(status: TaskStatus): boolean {
    return terminalStatuses.has(status)
}

/** 数据库原始任务行。 */
interface RawTaskRow {
    task_id: string
    type: string
    album_id: number | null
    status: string
    progress: number
    total: number
    payload_json: string
    current: string | null
    result_json: string | null
    error_code: string | null
    created_at: number
    row_key: number
    started_at: number | null
    finished_at: number | null
}

/**
 * 安全解析 JSON 文本。
 *
 * 任务行里的 payload/result 由历史版本或外部工具写入，可能损坏或被手改成非法 JSON；
 * 单行损坏不应该让整个任务列表请求失败，因此解析失败时退回调用方给的兜底值。
 *
 * @param text 待解析文本，空值直接返回兜底值
 * @param fallback 解析失败时的兜底值
 * @returns 解析结果或兜底值
 */
function parseJsonSafely<T>(text: string | null, fallback: T): T {
    if (text === null || text === '') {
        return fallback
    }
    try {
        return JSON.parse(text) as T
    } catch {
        return fallback
    }
}

/**
 * 映射任务行。
 *
 * @param row 原始行
 * @returns 任务摘要
 */
function toTask(row: RawTaskRow): TaskSummary {
    return {
        id: row.task_id,
        type: row.type,
        albumId: row.album_id,
        status: row.status as TaskStatus,
        progress: row.progress,
        total: row.total,
        current: row.current,
        payload: parseJsonSafely<unknown>(row.payload_json, null),
        result: parseJsonSafely<unknown>(row.result_json, null),
        errorCode: row.error_code,
        createdAt: fromUnixSeconds(row.created_at),
        startedAt: row.started_at === null ? null : fromUnixSeconds(row.started_at),
        finishedAt: row.finished_at === null ? null : fromUnixSeconds(row.finished_at),
    }
}

/**
 * 解析任务游标。
 *
 * @param cursor 游标文本
 * @returns 时间与 ID；非法返回 null
 */
function parseCursor(cursor: string): { time: number; id: string } | null {
    const separator = cursor.indexOf(':')
    if (separator <= 0) {
        return null
    }
    const time = Number(cursor.slice(0, separator))
    const id = cursor.slice(separator + 1)
    if (!Number.isInteger(time) || id.length === 0) {
        return null
    }
    return { time, id }
}

/** 取消标记集合上限：超限按插入顺序淘汰最旧项，避免长期运行只增不减（ENG-19）。 */
const MAX_CANCELLED_MARKERS = 5000

/**
 * 统一任务中心：创建、进度、取消与重启恢复。
 */
export class TaskCenter {
    private readonly database: AppDatabase
    private readonly events?: (event: TaskEvent) => void
    private readonly now: () => number
    private readonly intervalMs: number
    private readonly controllers = new Map<string, AbortController>()
    private readonly cancelled = new Set<string>()
    /** 已确认进入终态的任务 ID 缓存：批量循环里避免每个资产都回表查状态。 */
    private readonly terminated = new Set<string>()
    private readonly paused = new Set<string>()
    private readonly waiters = new Map<string, Set<() => void>>()
    private readonly lastEmit = new Map<string, number>()
    /** 最近一次写入磁盘的时间，用于节流进度写库。 */
    private readonly lastFlush = new Map<string, number>()
    /** 最近一次写入 current 的时间，用于节流高频条目切换。 */
    private readonly lastCurrentFlush = new Map<string, number>()
    /** 进度缓存，避免每张图都回表读任务行。 */
    private readonly progressCache = new Map<string, TaskSummary>()
    /** 关闭后用于读取的任务快照，避免流水线在关库之后还要回表。 */
    private readonly closedTasks = new Map<string, TaskSummary>()
    /** 任务中心是否已关闭。 */
    private closed = false
    private seq = 0

    /**
     * 创建任务中心。
     *
     * @param options 任务中心参数
     */
    constructor(options: TaskCenterOptions) {
        this.database = options.database
        this.events = options.events
        this.now = options.now ?? Date.now
        this.intervalMs = options.progressIntervalMs ?? 250
    }

    /**
     * 发出任务事件。
     *
     * @param type 事件类型
     * @param task 任务
     * @returns 无
     */
    private emit(type: TaskEvent['type'], task: TaskSummary): void {
        this.seq += 1
        try {
            this.events?.({
                seq: this.seq,
                type,
                taskId: task.id,
                taskType: task.type,
                status: task.status,
                completed: task.progress,
                total: task.total,
                current: task.current ?? null,
            })
        } catch {
            // 事件订阅方异常不影响任务状态机。
        }
    }

    /**
     * 记录取消标记并按上限淘汰最旧项，避免任务数量长期增长时集合只增不减（ENG-19）。
     *
     * @param id 任务 ID
     * @returns 无
     */
    private rememberCancelled(id: string): void {
        this.cancelled.add(id)
        while (this.cancelled.size > MAX_CANCELLED_MARKERS) {
            const oldest = this.cancelled.values().next().value
            if (oldest === undefined) {
                break
            }
            this.cancelled.delete(oldest)
        }
    }

    /**
     * 关闭任务中心：先冻结任务快照，之后所有读写都只走快照。
     *
     * 引擎关库时后台流水线可能还在收尾（取消、失败、完成），此时再写库会抛
     * "database is not open" 并变成未处理的 Promise 拒绝；因此关闭后一律按幂等处理。
     *
     * @returns 无
     */
    close(): void {
        if (this.closed) {
            return
        }
        this.closed = true
        try {
            const rows = this.database
                .prepare('SELECT * FROM tasks')
                .all() as unknown as RawTaskRow[]
            for (const row of rows) {
                this.closedTasks.set(row.task_id, toTask(row))
            }
        } catch {
            // 库已不可读时保留空快照，收尾动作退化为无操作。
        }
        for (const bucket of this.waiters.values()) {
            for (const waiter of bucket) {
                waiter()
            }
        }
        this.waiters.clear()
        this.paused.clear()
        this.cancelled.clear()
        this.controllers.clear()
    }

    /**
     * 读取任务。
     *
     * @param id 任务 ID
     * @returns 任务；不存在或任务中心已关闭且无快照时返回 null
     */
    get(id: string): TaskSummary | null {
        if (this.closed) {
            return this.closedTasks.get(id) ?? null
        }
        const row = this.database.prepare('SELECT * FROM tasks WHERE task_id = ?').get(id) as
            RawTaskRow | undefined
        return row ? toTask(row) : null
    }

    /**
     * 创建任务，状态为 pending。
     *
     * @param input 创建参数
     * @returns 新任务
     */
    create(input: CreateTaskInput): TaskSummary {
        if (this.closed) {
            throw new RangeError('任务中心已关闭')
        }
        const id = input.id ?? randomBytes(8).toString('hex')
        // 同一 ID 被重新创建时清除历史取消标记。
        this.cancelled.delete(id)
        this.terminated.delete(id)
        const createdAt = toUnixSeconds(this.now())
        this.database
            .prepare(
                `INSERT INTO tasks (task_id, type, album_id, status, progress, total, payload_json,
                    created_at)
                 VALUES (?, ?, ?, 'pending', 0, 0, ?, ?)`,
            )
            .run(
                id,
                input.type,
                input.albumId ?? null,
                JSON.stringify(input.payload ?? {}),
                createdAt,
            )
        const task = this.get(id)!
        this.emit('task.status', task)
        return task
    }

    /**
     * 标记任务开始运行。
     *
     * 允许从 pending、paused 与 interrupted 状态重新开始，便于断点续跑。
     *
     * @param id 任务 ID
     * @returns 更新后的任务
     * @throws {RangeError} 任务不存在或已进入结束态时抛出
     */
    start(id: string): TaskSummary {
        const task = this.get(id)
        if (!task) {
            throw new RangeError('任务不存在')
        }
        if (task.status === 'running') {
            return task
        }
        if (terminalStatuses.has(task.status) && task.status !== 'interrupted') {
            throw new RangeError('任务已结束')
        }
        if (this.closed) {
            return task
        }
        this.paused.delete(id)
        this.cancelled.delete(id)
        this.terminated.delete(id)
        this.database
            .prepare(
                `UPDATE tasks SET status = 'running', started_at = ?, finished_at = NULL,
                    error_code = NULL WHERE task_id = ?`,
            )
            .run(toUnixSeconds(task.startedAt ?? this.now()), id)
        this.controllers.set(id, new AbortController())
        this.progressCache.delete(id)
        const updated = this.get(id)!
        this.emit('task.status', updated)
        this.releaseWaiters(id)
        return updated
    }

    /**
     * 暂停任务：运行中的循环会在下一个检查点挂起。
     *
     * @param id 任务 ID
     * @returns 更新后的任务
     * @throws {RangeError} 任务不存在或不在运行中时抛出
     */
    pause(id: string): TaskSummary {
        const task = this.get(id)
        if (!task) {
            throw new RangeError('任务不存在')
        }
        if (task.status !== 'running' || this.closed) {
            return task
        }
        this.paused.add(id)
        this.database.prepare("UPDATE tasks SET status = 'paused' WHERE task_id = ?").run(id)
        this.progressCache.delete(id)
        const updated = this.get(id)!
        this.emit('task.status', updated)
        return updated
    }

    /**
     * 继续已暂停的任务。
     *
     * @param id 任务 ID
     * @returns 更新后的任务
     * @throws {RangeError} 任务不存在或不在暂停状态时抛出
     */
    resume(id: string): TaskSummary {
        const task = this.get(id)
        if (!task) {
            throw new RangeError('任务不存在')
        }
        if (task.status !== 'paused' || this.closed) {
            return task
        }
        this.paused.delete(id)
        this.database.prepare("UPDATE tasks SET status = 'running' WHERE task_id = ?").run(id)
        this.progressCache.delete(id)
        const updated = this.get(id)!
        this.emit('task.status', updated)
        this.releaseWaiters(id)
        return updated
    }

    /**
     * 等待任务从暂停状态恢复。
     *
     * 任务被取消或删除时以取消错误结束等待，避免任务循环挂死。
     *
     * @param id 任务 ID
     * @param signal 取消信号
     * @returns 无
     * @throws {Error} 等待期间任务被取消时抛出
     */
    async waitIfPaused(id: string, signal?: AbortSignal): Promise<void> {
        if (this.closed) {
            return
        }
        while (this.paused.has(id)) {
            if (signal?.aborted || this.cancelled.has(id)) {
                throw new Error('任务已取消')
            }
            await new Promise<void>((resolve, reject) => {
                let settled = false
                const onDone = (): void => {
                    settle()
                }
                const onAbort = (): void => {
                    settle(new Error('任务已取消'))
                }
                const settle = (error?: Error): void => {
                    if (settled) {
                        return
                    }
                    settled = true
                    signal?.removeEventListener('abort', onAbort)
                    this.waiters.get(id)?.delete(onDone)
                    if (error) {
                        reject(error)
                    } else {
                        resolve()
                    }
                }
                let bucket = this.waiters.get(id)
                if (!bucket) {
                    bucket = new Set()
                    this.waiters.set(id, bucket)
                }
                bucket.add(onDone)
                signal?.addEventListener('abort', onAbort, { once: true })
            })
            if (signal?.aborted || this.cancelled.has(id)) {
                throw new Error('任务已取消')
            }
        }
    }

    /**
     * 删除任务记录；运行中的任务会先被取消。
     *
     * @param id 任务 ID
     * @returns 是否删除
     */
    remove(id: string): boolean {
        if (this.closed) {
            return false
        }
        const task = this.get(id)
        if (!task) {
            return false
        }
        // 先打取消标记再删行：导入/分析通过 isCancelled 判断是否继续，
        // 删掉标记会让任务记录消失但后台继续复制与写库。
        this.rememberCancelled(id)
        this.terminated.delete(id)
        this.controllers.get(id)?.abort()
        this.paused.delete(id)
        this.controllers.delete(id)
        this.lastEmit.delete(id)
        this.lastFlush.delete(id)
        this.lastCurrentFlush.delete(id)
        this.progressCache.delete(id)
        this.releaseWaiters(id)
        this.database.transaction(() => {
            this.database.prepare('DELETE FROM tasks WHERE task_id = ?').run(id)
            this.database.prepare('DELETE FROM import_items WHERE task_id = ?').run(id)
            this.database.prepare('DELETE FROM import_tasks WHERE task_id = ?').run(id)
        })
        return true
    }

    /**
     * 批量删除任务记录，运行中的任务先被取消。
     *
     * @param ids 任务 ID 列表
     * @returns 实际删除的任务数
     */
    removeMany(ids: readonly string[]): number {
        let deleted = 0
        for (const id of ids) {
            if (this.remove(id)) {
                deleted += 1
            }
        }
        return deleted
    }

    /**
     * 按终态清理任务记录。
     *
     * 只接受终态（已完成、失败、已取消、中断），运行中的任务不会被清理，
     * 避免后台任务被误删后仍继续写库。
     *
     * @param statuses 目标状态列表
     * @returns 实际删除的任务数
     */
    clearByStatus(statuses: readonly TaskStatus[]): number {
        if (this.closed) {
            return 0
        }
        const targets = statuses.filter((status) => terminalStatuses.has(status))
        if (targets.length === 0) {
            return 0
        }
        const placeholders = targets.map(() => '?').join(', ')
        const rows = this.database
            .prepare(`SELECT task_id FROM tasks WHERE status IN (${placeholders})`)
            .all(...targets) as unknown as { task_id: string }[]
        return this.removeMany(rows.map((row) => row.task_id))
    }

    /**
     * 唤醒等待暂停恢复的任务。
     *
     * @param id 任务 ID
     * @returns 无
     */
    private releaseWaiters(id: string): void {
        const bucket = this.waiters.get(id)
        if (!bucket) {
            return
        }
        this.waiters.delete(id)
        for (const waiter of bucket) {
            waiter()
        }
    }

    /**
     * 更新任务进度，按节流间隔发送事件。
     *
     * 任务已进入终态时幂等忽略，返回当前任务快照，避免取消与收尾竞态抛错。
     *
     * @param id 任务 ID
     * @param completed 已完成数量
     * @param total 总数量
     * @returns 更新后的任务；任务已被删除时返回 null
     */
    progress(id: string, completed: number, total?: number): TaskSummary | null {
        const cached = this.progressCache.get(id)
        const task: TaskSummary | null = cached ?? this.get(id)
        if (!task || terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        const now = this.now()
        const nextTotal = total ?? task.total
        const finished = nextTotal > 0 && completed >= nextTotal
        // 写库同样节流：导入 10 万张时每张都写会放大成 10 万次事务。
        if (finished || now - (this.lastFlush.get(id) ?? 0) >= this.intervalMs) {
            this.database
                .prepare('UPDATE tasks SET progress = ?, total = ? WHERE task_id = ?')
                .run(completed, nextTotal, id)
            this.lastFlush.set(id, now)
        }
        const updated: TaskSummary = { ...task, progress: completed, total: nextTotal }
        this.progressCache.set(id, updated)
        const last = this.lastEmit.get(id) ?? 0
        if (finished || now - last >= this.intervalMs) {
            this.lastEmit.set(id, now)
            this.emit('task.progress', updated)
        }
        return updated
    }

    /**
     * 合并更新进度与当前条目，按节流窗口只写库并广播一次。
     *
     * 同一批资产既有进度又有当前条目时，拆成 progress + setCurrent 会产生两次写库与两条
     * IPC 事件；这里合并成一次更新，界面收到的每一条事件都携带完整进度与当前条目。
     * 进度按节流窗口合并，`done >= total` 的收尾帧立即落盘，保证任务完成时进度能到 100%。
     *
     * @param id 任务 ID
     * @param completed 已完成数量
     * @param total 总数量
     * @param current 当前条目展示名；undefined 保留旧值，null 清空
     * @param force 是否忽略节流窗口立即广播（阶段切换时使用）
     * @returns 更新后的任务；任务不存在或已终态时返回当前快照
     */
    reportProgress(
        id: string,
        completed: number,
        total?: number,
        current?: string | null,
        force = false,
    ): TaskSummary | null {
        const cached = this.progressCache.get(id)
        const task = cached ?? this.get(id)
        if (!task || terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        const now = this.now()
        const safeCompleted = Number.isFinite(completed)
            ? Math.max(0, Math.floor(completed))
            : task.progress
        const nextTotal =
            total !== undefined && Number.isFinite(total)
                ? Math.max(0, Math.floor(total))
                : task.total
        const safeTotal = Math.max(nextTotal, safeCompleted)
        const nextCurrent =
            current === undefined
                ? (task.current ?? null)
                : current === null
                  ? null
                  : current.slice(0, MAX_CURRENT_LENGTH)
        const finished = safeTotal > 0 && safeCompleted >= safeTotal
        const changed =
            safeCompleted !== task.progress ||
            safeTotal !== task.total ||
            nextCurrent !== (task.current ?? null)
        const updated: TaskSummary = {
            ...task,
            progress: safeCompleted,
            total: safeTotal,
            current: nextCurrent,
        }
        this.progressCache.set(id, updated)
        if (!changed) {
            return updated
        }
        const lastFlushAt = this.lastFlush.get(id)
        if (
            finished ||
            force ||
            lastFlushAt === undefined ||
            now - lastFlushAt >= this.intervalMs
        ) {
            this.database
                .prepare('UPDATE tasks SET progress = ?, total = ?, current = ? WHERE task_id = ?')
                .run(safeCompleted, safeTotal, nextCurrent, id)
            this.lastFlush.set(id, now)
            this.lastCurrentFlush.set(id, now)
            this.lastEmit.set(id, now)
            this.emit('task.progress', updated)
        }
        return updated
    }

    /**
     * 记录当前处理条目并立即广播一次进度事件。
     *
     * 长任务需要让用户看到「正在处理哪一个」，因此当前条目不走进度节流：
     * 每次切换条目写一行库并发一个事件，条目切换频率受上游限流约束，开销可忽略。
     * 任务已进入终态时幂等忽略。
     *
     * @param id 任务 ID
     * @param current 当前条目展示名，传入 null 表示清空
     * @returns 更新后的任务；任务已被删除时返回 null
     */
    setCurrent(id: string, current: string | null): TaskSummary | null {
        const task = this.progressCache.get(id) ?? this.get(id)
        if (!task || terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        const value = current === null ? null : current.slice(0, MAX_CURRENT_LENGTH)
        if (task.current === value) {
            return task
        }
        const now = this.now()
        const lastFlushAt = this.lastCurrentFlush.get(id)
        // 首次切换无条件写库，之后按窗口节流，避免首条展示被吞掉。
        if (lastFlushAt !== undefined && now - lastFlushAt < this.intervalMs) {
            return task
        }
        this.lastCurrentFlush.set(id, now)
        this.database.prepare('UPDATE tasks SET current = ? WHERE task_id = ?').run(value, id)
        const updated: TaskSummary = { ...task, current: value }
        this.progressCache.set(id, updated)
        this.lastEmit.set(id, now)
        this.emit('task.progress', updated)
        return updated
    }

    /**
     * 完成任务。
     *
     * 任务已进入终态时幂等忽略，返回当前任务快照。
     *
     * @param id 任务 ID
     * @param result 任务结果
     * @param progress 实际完成量；省略时按 `total` 记满进度（例如提前收尾的部分完成须显式传入）
     * @returns 更新后的任务
     * @throws {RangeError} 任务不存在时抛出
     */
    complete(id: string, result?: unknown, progress?: number): TaskSummary {
        const cached = this.progressCache.get(id)
        const task = this.requireExisting(id)
        if (terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        // 收尾时以缓存中最新的总数为准：进度写入按节流合并时数据库可能还是旧的 total。
        const total = Math.max(task.total, cached?.total ?? 0)
        // 不能无条件写满：提前收尾的任务必须停在真实处理数，否则界面显示「全部完成」。
        const done = typeof progress === 'number' && Number.isFinite(progress) ? progress : total
        this.database
            .prepare(
                `UPDATE tasks SET status = 'completed', result_json = ?, progress = ?, total = ?,
                    current = NULL, finished_at = ? WHERE task_id = ?`,
            )
            .run(
                result === undefined ? null : JSON.stringify(result),
                done,
                total,
                toUnixSeconds(this.now()),
                id,
            )
        this.finish(id)
        return this.get(id)!
    }

    /**
     * 标记任务部分完成：保留已处理进度与结果，断点由任务自身保存。
     *
     * 用于「主动熔断」的场景（限流、连续失败达阈值）：任务不再拥有完整成功语义，
     * 但也没有失败到无法解释，界面应显示「部分完成，可继续」。
     *
     * @param id 任务 ID
     * @param result 任务结果
     * @param progress 实际完成量
     * @returns 更新后的任务
     * @throws {RangeError} 任务不存在时抛出
     */
    partial(id: string, result: unknown, progress: number): TaskSummary {
        const task = this.requireExisting(id)
        if (terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        const done = Number.isFinite(progress) ? Math.max(0, progress) : task.progress
        this.database
            .prepare(
                `UPDATE tasks SET status = 'partial', result_json = ?, progress = ?,
                    current = NULL, finished_at = ? WHERE task_id = ?`,
            )
            .run(
                result === undefined ? null : JSON.stringify(result),
                done,
                toUnixSeconds(this.now()),
                id,
            )
        this.finish(id)
        return this.get(id)!
    }

    /**
     * 标记任务失败。
     *
     * 任务已进入终态时幂等忽略，返回当前任务快照。
     *
     * @param id 任务 ID
     * @param errorCode 错误码
     * @returns 更新后的任务
     * @throws {RangeError} 任务不存在时抛出
     */
    fail(id: string, errorCode: string): TaskSummary {
        const task = this.requireExisting(id)
        if (terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        this.database
            .prepare(
                `UPDATE tasks SET status = 'failed', error_code = ?, current = NULL,
                    finished_at = ? WHERE task_id = ?`,
            )
            .run(errorCode, toUnixSeconds(this.now()), id)
        this.finish(id)
        return this.get(id)!
    }

    /**
     * 取消任务并触发取消信号。
     *
     * @param id 任务 ID
     * @returns 更新后的任务；任务不存在返回 null
     */
    cancel(id: string): TaskSummary | null {
        const task = this.get(id)
        if (!task) {
            return null
        }
        if (terminalStatuses.has(task.status) || this.closed) {
            return task
        }
        this.rememberCancelled(id)
        this.paused.delete(id)
        this.controllers.get(id)?.abort()
        this.releaseWaiters(id)
        this.database
            .prepare(
                "UPDATE tasks SET status = 'cancelled', current = NULL, finished_at = ? WHERE task_id = ?",
            )
            .run(toUnixSeconds(this.now()), id)
        this.finish(id)
        return this.get(id)!
    }

    /**
     * 获取任务取消信号。
     *
     * @param id 任务 ID
     * @returns 取消信号；未知任务返回一个永不取消的信号
     */
    signal(id: string): AbortSignal {
        if (this.closed) {
            return AbortSignal.abort()
        }
        let controller = this.controllers.get(id)
        if (!controller) {
            controller = new AbortController()
            this.controllers.set(id, controller)
        }
        return controller.signal
    }

    /**
     * 判断任务是否已结束（终态或记录已删除）。
     *
     * @param id 任务 ID
     * @returns 是否已进入终态
     */
    isTerminal(id: string): boolean {
        if (this.terminated.has(id)) {
            return true
        }
        if (this.closed) {
            const snapshot = this.closedTasks.get(id)
            return snapshot !== undefined && terminalStatuses.has(snapshot.status)
        }
        const task = this.get(id)
        if (!task || !terminalStatuses.has(task.status)) {
            return false
        }
        this.rememberTerminated(id)
        return true
    }

    /**
     * 记录已终态任务并按上限淘汰最旧项，避免长跑进程只增不减。
     *
     * @param id 任务 ID
     * @returns 无
     */
    private rememberTerminated(id: string): void {
        this.terminated.add(id)
        while (this.terminated.size > MAX_CANCELLED_MARKERS) {
            const oldest = this.terminated.values().next().value
            if (oldest === undefined) {
                break
            }
            this.terminated.delete(oldest)
        }
    }

    /**
     * 判断任务是否已取消。
     *
     * @param id 任务 ID
     * @returns 是否取消
     */
    isCancelled(id: string): boolean {
        return this.closed || this.cancelled.has(id)
    }

    /**
     * 判断任务是否处于暂停状态。
     *
     * @param id 任务 ID
     * @returns 是否暂停
     */
    isPaused(id: string): boolean {
        return this.paused.has(id)
    }

    /**
     * 列出任务，按创建时间倒序。
     *
     * @param filter 过滤与分页
     * @returns 任务分页
     * @throws {RangeError} 游标非法时抛出
     */
    list(filter: ListTasksFilter = {}): { items: TaskSummary[]; nextCursor: string | null } {
        const limit = filter.limit ?? 50
        const cursor = filter.cursor ? parseCursor(filter.cursor) : null
        if (filter.cursor && !cursor) {
            throw new RangeError('任务游标格式非法')
        }
        const clauses: string[] = []
        const values: (string | number)[] = []
        if (filter.status) {
            clauses.push('status = ?')
            values.push(filter.status)
        }
        if (filter.albumId) {
            clauses.push('album_id = ?')
            values.push(filter.albumId)
        }
        if (cursor) {
            clauses.push('(created_at < ? OR (created_at = ? AND rowid < CAST(? AS INTEGER)))')
            values.push(cursor.time, cursor.time, cursor.id)
        }
        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
        const rows = this.database
            .prepare(
                `SELECT *, rowid AS row_key FROM tasks ${where}
                 ORDER BY created_at DESC, rowid DESC LIMIT ?`,
            )
            .all(...values, limit + 1) as unknown as RawTaskRow[]
        const page = rows.slice(0, limit)
        const last = page.at(-1)
        return {
            items: page.map(toTask),
            nextCursor:
                rows.length > limit && last
                    ? `${String(last.created_at)}:${String(last.row_key)}`
                    : null,
        }
    }

    /**
     * 查找同类（可按相册限定）仍在排队、运行或暂停中的任务。
     *
     * 路由据此合并重复导入，渲染层用同一任务态作为拖放/按钮守卫。
     *
     * @param type 任务类型
     * @param albumId 可选相册 ID
     * @returns 最近一条活动任务；没有时为 undefined
     */
    findActive(type: string, albumId?: number): TaskSummary | undefined {
        const row = this.database
            .prepare(
                `SELECT * FROM tasks
                 WHERE status IN ('pending', 'running', 'paused') AND type = ?
                   ${albumId === undefined ? '' : 'AND album_id = ?'}
                 ORDER BY created_at DESC, rowid DESC LIMIT 1`,
            )
            .get(...(albumId === undefined ? [type] : [type, albumId])) as RawTaskRow | undefined
        return row ? toTask(row) : undefined
    }

    /**
     * 重启恢复：把未完成任务标记为中断。
     *
     * @returns 被标记为中断的任务数
     */
    recover(): number {
        if (this.closed) {
            return 0
        }
        const result = this.database
            .prepare(
                `UPDATE tasks SET status = 'interrupted', current = NULL, finished_at = ?
                 WHERE status IN ('pending', 'running', 'paused')`,
            )
            .run(toUnixSeconds(this.now())) as { changes: number }
        // 崩溃恢复：被中断任务持有的相册锁必须立即释放，否则用户重启后半小时内无法再导入。
        this.database
            .prepare(
                `DELETE FROM album_locks
                 WHERE task_id IS NOT NULL
                   AND task_id IN (SELECT task_id FROM tasks WHERE status = 'interrupted')`,
            )
            .run()
        this.controllers.clear()
        this.paused.clear()
        this.cancelled.clear()
        return Number(result.changes)
    }

    /**
     * 读取任务，不存在时抛出。
     *
     * @param id 任务 ID
     * @returns 当前任务
     * @throws {RangeError} 任务不存在时抛出
     */
    private requireExisting(id: string): TaskSummary {
        const task = this.get(id)
        if (!task) {
            throw new RangeError('任务不存在')
        }
        return task
    }

    /**
     * 清理任务运行时状态并发送终态事件。
     *
     * @param id 任务 ID
     * @returns 无
     */
    private finish(id: string): void {
        this.controllers.delete(id)
        this.paused.delete(id)
        this.lastEmit.delete(id)
        this.lastFlush.delete(id)
        this.lastCurrentFlush.delete(id)
        this.progressCache.delete(id)
        this.releaseWaiters(id)
        const task = this.get(id)
        if (task) {
            if (terminalStatuses.has(task.status)) {
                this.rememberTerminated(id)
            }
            this.emit('task.status', task)
        }
    }
}

/**
 * 创建任务中心。
 *
 * @param options 任务中心参数
 * @returns 任务中心实例
 */
export function createTaskCenter(options: TaskCenterOptions): TaskCenter {
    return new TaskCenter(options)
}
