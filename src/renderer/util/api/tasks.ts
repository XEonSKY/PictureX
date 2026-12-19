import type {
    ClearTasksResult,
    PictureXApi,
    TaskPage,
    TaskSummary,
    TaskTerminalStatus,
} from '../../contracts'
import {
    buildPath,
    buildQueryObject,
    cancelTaskRoute,
    clearTasksRoute,
    deleteTaskRoute,
    getTaskRoute,
    listTasksRoute,
    pauseTaskRoute,
    resumeTaskRoute,
    retryTaskRoute,
    startTaskRoute,
} from '../../contracts'
import { createRequest, requestData, EngineRequestError } from './core'
import { t } from '../i18n'

/**
 * 读取任务分页。
 *
 * @param status 可选状态过滤
 * @param albumId 可选相册过滤
 * @param limit 返回条数上限，默认 50，契约上限 200
 * @returns 任务分页
 */
export function listTasks(status?: string, albumId?: string, limit = 50): Promise<TaskPage> {
    const query = buildQueryObject({ limit: String(limit), status, albumId })
    return requestData<TaskPage>(createRequest('GET', listTasksRoute.path, { query }))
}

/**
 * 取消任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function cancelTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest('POST', buildPath(cancelTaskRoute, { taskId })))
}

/**
 * 开始或续跑任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function startTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest('POST', buildPath(startTaskRoute, { taskId })))
}

/**
 * 暂停任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function pauseTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest('POST', buildPath(pauseTaskRoute, { taskId })))
}

/**
 * 继续已暂停的任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function resumeTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest('POST', buildPath(resumeTaskRoute, { taskId })))
}

/**
 * 删除任务记录。
 *
 * @param taskId 任务 ID
 * @returns 是否删除
 */
export function deleteTask(taskId: string): Promise<{ removed: boolean }> {
    return requestData<{ removed: boolean }>(
        createRequest('DELETE', buildPath(deleteTaskRoute, { taskId })),
    )
}

/**
 * 批量清理任务记录。
 *
 * 传入 `ids` 精确删除指定任务；传入 `statuses` 清理对应终态的任务。
 *
 * @param body 任务 ID 列表或终态列表
 * @returns 实际删除数量
 */
export function clearTasks(body: {
    ids?: string[]
    statuses?: TaskTerminalStatus[]
}): Promise<ClearTasksResult> {
    return requestData<ClearTasksResult>(createRequest('POST', clearTasksRoute.path, { body }))
}

/**
 * 读取单个任务。
 *
 * @param taskId 任务 ID
 * @returns 任务摘要
 */
export function getTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest('GET', buildPath(getTaskRoute, { taskId })))
}

/**
 * 按原参数重试任务。
 *
 * @param taskId 源任务 ID
 * @returns 新任务
 */
export function retryTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest('POST', buildPath(retryTaskRoute, { taskId })))
}

/**
 * 等待任务进入终态。
 *
 * 订阅引擎任务事件即时唤醒，同时保留低频轮询兜底（事件可能因重连丢失）。
 * 终态为失败、取消或中断时抛出异常，避免调用方把失败当成功展示。
 *
 * @param taskId 任务 ID
 * @param options 轮询间隔、超时与是否容忍失败
 * @returns 终态任务
 * @throws {EngineRequestError} 任务失败/取消/中断或等待超时时抛出
 */
export async function waitForTask(
    taskId: string,
    options: { intervalMs?: number; timeoutMs?: number; allowFailure?: boolean } = {},
): Promise<TaskSummary> {
    const interval = options.intervalMs ?? 2000
    // `Number.POSITIVE_INFINITY` 表示不设上限：长任务（例如数万条的 Pixiv 同步）
    // 的后台生命周期远长于默认等待窗口，超时只应提示「仍在后台运行」，而不是失败。
    const deadline =
        options.timeoutMs === undefined
            ? Date.now() + 120_000
            : Number.isFinite(options.timeoutMs)
              ? Date.now() + options.timeoutMs
              : Number.POSITIVE_INFINITY
    const terminal = new Set<TaskSummary['status']>([
        'completed',
        'partial',
        'failed',
        'cancelled',
        'interrupted',
    ])
    const bridge = (globalThis as { picturex?: PictureXApi }).picturex
    let wake: (() => void) | null = null
    const unsubscribe = bridge?.engine.onEvent((event) => {
        if (event.type === 'task.status' && event.taskId === taskId && terminal.has(event.status)) {
            wake?.()
        }
    })
    try {
        for (;;) {
            const task = await getTask(taskId)
            if (terminal.has(task.status)) {
                if (
                    !options.allowFailure &&
                    task.status !== 'completed' &&
                    task.status !== 'partial'
                ) {
                    if (task.status === 'cancelled') {
                        throw new EngineRequestError('CANCELLED', t('errors.task.CANCELLED'))
                    }
                    if (task.status === 'interrupted') {
                        throw new EngineRequestError('INTERRUPTED', t('errors.task.INTERRUPTED'))
                    }
                    throw new EngineRequestError(
                        task.errorCode ?? 'UNAVAILABLE',
                        t('errors.task.failed', { code: task.errorCode ?? 'UNKNOWN' }),
                    )
                }
                return task
            }
            if (Date.now() > deadline) {
                throw new EngineRequestError('TIMEOUT', t('errors.task.TIMEOUT'))
            }
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, interval)
                wake = () => {
                    clearTimeout(timer)
                    resolve()
                }
            })
            wake = null
        }
    } finally {
        unsubscribe?.()
    }
}
