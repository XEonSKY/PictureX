import type { ClearTasksResult, TaskPage, TaskSummary, TaskTerminalStatus } from '../../contracts'
import {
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
} from '../../contracts/commands'
import { createRequest, requestData } from './core'

/**
 * 读取任务分页。
 *
 * @param status 可选状态过滤
 * @param albumId 可选相册过滤
 * @param limit 返回条数上限，默认 50，契约上限 200
 * @returns 任务分页
 */
export function listTasks(status?: string, albumId?: number, limit = 50): Promise<TaskPage> {
    const query = buildQueryObject({ limit: String(limit), status, albumId })
    return requestData<TaskPage>(createRequest(listTasksRoute, {}, { query }))
}

/**
 * 取消任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function cancelTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest(cancelTaskRoute, { taskId }))
}

/**
 * 开始或续跑任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function startTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest(startTaskRoute, { taskId }))
}

/**
 * 暂停任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function pauseTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest(pauseTaskRoute, { taskId }))
}

/**
 * 继续已暂停的任务。
 *
 * @param taskId 任务 ID
 * @returns 更新后的任务
 */
export function resumeTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest(resumeTaskRoute, { taskId }))
}

/**
 * 删除任务记录。
 *
 * @param taskId 任务 ID
 * @returns 是否删除
 */
export function deleteTask(taskId: string): Promise<{ removed: boolean }> {
    return requestData<{ removed: boolean }>(createRequest(deleteTaskRoute, { taskId }))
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
    return requestData<ClearTasksResult>(createRequest(clearTasksRoute, {}, { body }))
}

/**
 * 读取单个任务。
 *
 * @param taskId 任务 ID
 * @returns 任务摘要
 */
export function getTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest(getTaskRoute, { taskId }))
}

/**
 * 按原参数重试任务。
 *
 * @param taskId 源任务 ID
 * @returns 新任务
 */
export function retryTask(taskId: string): Promise<TaskSummary> {
    return requestData<TaskSummary>(createRequest(retryTaskRoute, { taskId }))
}
