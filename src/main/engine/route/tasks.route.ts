import {
    AppError,
    cancelTaskRoute,
    clearTasksRoute,
    deleteTaskRoute,
    getTaskRoute,
    listTasksRoute,
    pauseTaskRoute,
    resumeTaskRoute,
    retryTaskRoute,
    startTaskRoute,
} from '../../../renderer/contracts'
import { type TaskSummary } from '../../../renderer/contracts'
import { type TaskCenter } from '../data/jobs'
import { type Router } from '../../../renderer/contracts'

/**
 * 任务中心查询、生命周期与重试路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface TaskRouteDeps {
    taskCenter: TaskCenter
    launchExistingTask: (task: TaskSummary) => TaskSummary
}

/**
 * 注册任务中心查询、生命周期与重试路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerTaskRoutes(router: Router, deps: TaskRouteDeps): void {
    const { taskCenter, launchExistingTask } = deps

    router.get(listTasksRoute, (ctx) => {
        try {
            return taskCenter.list({
                status: ctx.query.status,
                albumId: ctx.query.albumId,
                limit: ctx.query.limit,
                cursor: ctx.query.cursor,
            })
        } catch (error) {
            // 只把游标解析错误映射为 400，数据库异常继续交给统一错误处理。
            if (error instanceof RangeError) {
                throw new AppError('BAD_REQUEST', '任务游标格式非法')
            }
            throw error
        }
    })

    router.post(cancelTaskRoute, (ctx) => {
        const task = taskCenter.cancel(ctx.params.taskId)
        if (!task) {
            throw new AppError('NOT_FOUND', '任务不存在')
        }
        return task
    })

    router.get(getTaskRoute, (ctx) => {
        const task = taskCenter.get(ctx.params.taskId)
        if (!task) {
            throw new AppError('NOT_FOUND', '任务不存在')
        }
        return task
    })

    router.post(pauseTaskRoute, (ctx) => {
        try {
            return taskCenter.pause(ctx.params.taskId)
        } catch (error) {
            if (error instanceof RangeError) {
                throw new AppError('NOT_FOUND', '任务不存在')
            }
            throw error
        }
    })

    router.post(resumeTaskRoute, (ctx) => {
        try {
            return taskCenter.resume(ctx.params.taskId)
        } catch (error) {
            if (error instanceof RangeError) {
                throw new AppError('NOT_FOUND', '任务不存在')
            }
            throw error
        }
    })

    router.delete(deleteTaskRoute, (ctx) => ({
        removed: taskCenter.remove(ctx.params.taskId),
    }))

    router.post(clearTasksRoute, (ctx) => {
        const { ids, statuses } = ctx.body
        if (!ids && !statuses) {
            throw new AppError('BAD_REQUEST', '需要指定任务 ID 或状态')
        }
        return {
            deleted: taskCenter.removeMany(ids ?? []) + taskCenter.clearByStatus(statuses ?? []),
        }
    })

    router.post(startTaskRoute, (ctx) => {
        const task = taskCenter.get(ctx.params.taskId)
        if (!task) {
            throw new AppError('NOT_FOUND', '任务不存在')
        }
        if (task.status === 'running') {
            return task
        }
        try {
            return launchExistingTask(task)
        } catch (error) {
            // 终态任务 start 会抛 RangeError，统一映射为 CONFLICT 而非 INTERNAL（ENG-25）。
            if (error instanceof RangeError) {
                throw new AppError('CONFLICT', error.message)
            }
            throw error
        }
    })

    router.post(retryTaskRoute, (ctx) => {
        const source = taskCenter.get(ctx.params.taskId)
        if (!source) {
            throw new AppError('NOT_FOUND', '任务不存在')
        }
        const created = taskCenter.create({
            type: source.type,
            albumId: source.albumId,
            payload:
                source.payload && typeof source.payload === 'object'
                    ? (source.payload as Record<string, unknown>)
                    : {},
        })
        return launchExistingTask(created)
    })
}
