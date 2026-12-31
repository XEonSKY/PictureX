import { Worker } from 'node:worker_threads'
import { AppError, type AppErrorCode } from '../../renderer/contracts'
import { resolveBuiltWorkerPath } from '../worker-path'
import { readQueryRevisionToken } from './revision'
import { executeQueryTask, type QueryExecutorRuntime } from './runtime'
import type {
    QueryTask,
    QueryTaskKind,
    QueryTaskMap,
    QueryTaskResult,
    QueryWorkerError,
    QueryWorkerRequest,
    QueryWorkerResponse,
} from './protocol'

/**
 * 同进程查询 worker 池。
 *
 * 设计约束（防回归）：
 * - 只承接“粗粒度只读查询”（列表/搜索/聚合/分组），不把单条 SQL 或热路径单行读取搬进 worker；
 * - worker 与主线程共用同一套执行函数，worker 不可用时自动内联兜底，结果必须一致；
 * - worker 只读：不得在任务里写数据库、改全局状态、发事件或碰 Electron API；
 * - 任务载荷与结果必须可结构化克隆；不要把带函数/类实例的上下文传进去。
 */

/** 查询池日志接口。 */
export interface QueryPoolLogger {
    /** 警告日志 */
    warn(message: string, meta?: unknown): void
}

/** 查询池配置。 */
export interface QueryPoolOptions {
    /** 是否启用 worker；测试与无构建产物环境应传 false 直接内联 */
    readonly enabled: boolean
    /** 引擎数据目录 */
    readonly dataDir: string
    /** 媒体签名密钥 */
    readonly mediaSecret: string
    /** 主线程内联执行时的运行环境（复用内核已有的 database/reader） */
    readonly inlineRuntime: QueryExecutorRuntime
    /** 日志 */
    readonly logger: QueryPoolLogger
    /** worker 数量上限，默认 2 */
    readonly size?: number
    /** 单任务超时毫秒，默认 30 秒 */
    readonly taskTimeoutMs?: number
}

/** 查询池接口。 */
export interface QueryPool {
    /**
     * 执行一条只读查询任务。
     *
     * @typeParam K 任务类型
     * @param kind 任务类型
     * @param payload 任务载荷
     * @returns 查询结果
     */
    readonly run: <K extends QueryTaskKind>(
        kind: K,
        payload: QueryTaskMap[K]['payload'],
    ) => Promise<QueryTaskResult<K>>
    /** 关闭全部查询 worker 并拒绝在途任务；返回的 Promise 在 worker 线程退出后兑现 */
    readonly close: () => Promise<void>
}

interface PendingQuery {
    readonly resolve: (value: unknown) => void
    readonly reject: (error: unknown) => void
    readonly timer: ReturnType<typeof setTimeout>
}

interface QuerySlot {
    worker: Worker | null
    readonly pending: Map<number, PendingQuery>
    closing: boolean
}

/** 连续失败熔断阈值与冷却时间：worker 环境不可用时避免反复创建。 */
const maxWorkerFailures = 3
const workerCooldownMs = 60_000

/**
 * 给带缓存的只读查询附加主线程写代次令牌。
 *
 * worker 线程看不到主线程的写入代次，缓存条目必须随令牌失效；这里在派发前统一
 * 读取当前令牌并写入载荷，内联路径与 worker 路径使用同一份载荷。
 *
 * @param task 查询任务
 * @returns 附加令牌后的任务
 */
function attachQueryRevision(task: QueryTask): QueryTask {
    const revision = readQueryRevisionToken()
    switch (task.kind) {
        case 'listAlbums':
            return { kind: 'listAlbums', payload: { ...task.payload, revision } }
        case 'listAssets':
            return { kind: 'listAssets', payload: { ...task.payload, revision } }
        case 'listLibraryAssets':
            return { kind: 'listLibraryAssets', payload: { ...task.payload, revision } }
        case 'queryTags':
            return { kind: 'queryTags', payload: { ...task.payload, revision } }
        default:
            return task
    }
}

/**
 * 把 worker 错误载荷还原成 AppError。
 *
 * @param error 错误载荷
 * @returns AppError
 */
function toAppError(error: QueryWorkerError): AppError {
    return new AppError(error.code as AppErrorCode, error.message, error.details)
}

/**
 * 创建同进程只读查询 worker 池。
 *
 * @param options 查询池配置
 * @returns 查询池
 */
export function createQueryPool(options: QueryPoolOptions): QueryPool {
    const poolSize = Math.max(1, options.size ?? 2)
    const taskTimeoutMs = options.taskTimeoutMs ?? 30_000
    const slots: QuerySlot[] = []
    let nextId = 1
    let closed = false
    let disabled = !options.enabled
    let workerFailures = 0
    let workerDisabledUntil = 0
    let loggedFallback = false

    /**
     * 创建一条 worker 槽位；构建产物缺失或进程创建失败时返回 null。
     *
     * @returns 槽位或 null
     */
    function spawnSlot(): QuerySlot | null {
        if (disabled || closed) {
            return null
        }
        const workerPath = resolveBuiltWorkerPath('query-worker.js')
        if (workerPath === null) {
            disabled = true
            return null
        }
        let worker: Worker
        try {
            worker = new Worker(workerPath)
        } catch (error) {
            workerFailures += 1
            if (workerFailures >= maxWorkerFailures) {
                workerDisabledUntil = Date.now() + workerCooldownMs
            }
            if (!loggedFallback) {
                loggedFallback = true
                options.logger.warn('Query worker unavailable; falling back to inline execution', {
                    error: error instanceof Error ? error.message : String(error),
                })
            }
            return null
        }
        const slot: QuerySlot = { worker, pending: new Map(), closing: false }
        const failAll = (reason: unknown): void => {
            const normalized =
                reason instanceof AppError
                    ? reason
                    : new AppError(
                          'UNAVAILABLE',
                          `查询 worker 异常：${reason instanceof Error ? reason.message : String(reason)}`,
                      )
            for (const [id, pending] of slot.pending) {
                clearTimeout(pending.timer)
                slot.pending.delete(id)
                pending.reject(normalized)
            }
            slot.worker = null
            slot.closing = true
            const index = slots.indexOf(slot)
            if (index >= 0) {
                slots.splice(index, 1)
            }
            workerFailures += 1
            if (workerFailures >= maxWorkerFailures) {
                workerDisabledUntil = Date.now() + workerCooldownMs
            }
            if (!loggedFallback) {
                loggedFallback = true
                options.logger.warn('Query worker stopped unexpectedly; using inline fallback', {
                    error: reason instanceof Error ? reason.message : String(reason),
                })
            }
        }
        worker.on('message', (message: QueryWorkerResponse) => {
            if (message.type !== 'result') {
                return
            }
            const pending = slot.pending.get(message.id)
            if (pending === undefined) {
                return
            }
            slot.pending.delete(message.id)
            clearTimeout(pending.timer)
            if (message.ok) {
                pending.resolve(message.data)
            } else {
                pending.reject(toAppError(message.error))
            }
        })
        worker.on('error', (error) => {
            failAll(error)
        })
        worker.on('exit', (code) => {
            if (!slot.closing && code !== 0) {
                failAll(new Error(`worker 退出码 ${String(code)}`))
            }
        })
        const init: QueryWorkerRequest = {
            type: 'init',
            dataDir: options.dataDir,
            mediaSecret: options.mediaSecret,
        }
        worker.postMessage(init)
        slots.push(slot)
        return slot
    }

    /**
     * 选择负载最轻的槽位；必要时新建（不超过上限）。
     *
     * @returns 槽位或 null（表示走内联）
     */
    function pickSlot(): QuerySlot | null {
        if (disabled || closed || Date.now() < workerDisabledUntil) {
            return null
        }
        if (slots.length < poolSize) {
            const created = spawnSlot()
            if (created !== null) {
                return created
            }
        }
        let best: QuerySlot | null = null
        for (const slot of slots) {
            if (best === null || slot.pending.size < best.pending.size) {
                best = slot
            }
        }
        return best
    }

    /**
     * 主线程内联执行兜底。
     *
     * @typeParam K 任务类型
     * @param task 查询任务
     * @returns 查询结果
     */
    async function runInline<K extends QueryTaskKind>(
        task: QueryTask,
    ): Promise<QueryTaskResult<K>> {
        return (await executeQueryTask(options.inlineRuntime, task)) as QueryTaskResult<K>
    }

    return {
        run: async <K extends QueryTaskKind>(
            kind: K,
            payload: QueryTaskMap[K]['payload'],
        ): Promise<QueryTaskResult<K>> => {
            if (closed) {
                throw new AppError('UNAVAILABLE', '查询服务已关闭')
            }
            const task = attachQueryRevision({ kind, payload } as QueryTask)
            const slot = pickSlot()
            if (slot === null) {
                return await runInline<K>(task)
            }
            const id = nextId
            nextId += 1
            return await new Promise<QueryTaskResult<K>>((resolve, reject) => {
                const timer = setTimeout(() => {
                    slot.pending.delete(id)
                    reject(new AppError('UNAVAILABLE', '查询任务超时'))
                }, taskTimeoutMs)
                slot.pending.set(id, {
                    resolve: (value) => resolve(value as QueryTaskResult<K>),
                    reject,
                    timer,
                })
                try {
                    const message: QueryWorkerRequest = { type: 'task', id, task }
                    const worker = slot.worker
                    if (worker === null) {
                        throw new AppError('UNAVAILABLE', '查询 worker 已退出')
                    }
                    worker.postMessage(message)
                } catch (error) {
                    slot.pending.delete(id)
                    clearTimeout(timer)
                    reject(error)
                }
            }).catch(async (error: unknown) => {
                // 传输层失败（worker 刚退出/无法通信）时回退内联；业务错误与超时直接向上抛。
                if (error instanceof AppError) {
                    if (error.code !== 'UNAVAILABLE' || error.message === '查询任务超时') {
                        throw error
                    }
                }
                return await runInline<K>(task)
            })
        },
        close: async () => {
            if (closed) {
                return
            }
            closed = true
            const terminations: Promise<number>[] = []
            for (const slot of slots.splice(0)) {
                slot.closing = true
                for (const [id, pending] of slot.pending) {
                    clearTimeout(pending.timer)
                    slot.pending.delete(id)
                    pending.reject(new AppError('UNAVAILABLE', '查询服务已关闭'))
                }
                try {
                    const message: QueryWorkerRequest = { type: 'close' }
                    slot.worker?.postMessage(message)
                } catch {
                    // worker 已退出：直接 terminate。
                }
                if (slot.worker !== null) {
                    terminations.push(slot.worker.terminate())
                }
            }
            await Promise.allSettled(terminations)
            // 内联兜底也可能懒加载过 Pixiv 只读连接，关闭时一并释放，避免数据目录迁移时占用句柄。
            if (options.inlineRuntime.pixiv !== undefined) {
                options.inlineRuntime.pixiv.close()
                options.inlineRuntime.pixiv = undefined
            }
        },
    }
}
