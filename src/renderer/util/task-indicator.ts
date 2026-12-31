import { computed, shallowRef, triggerRef } from 'vue'
import type { TaskProgressEvent, TaskStatusEvent, TaskSummary } from '../contracts'
import { getTask, listTasks } from './engine'

/** 仍在进行中的任务状态：只有这些状态才显示悬浮入口。 */
const activeStatuses = new Set<TaskSummary['status']>(['pending', 'running', 'paused'])

/** 归一化任务表：按任务 ID 存储完整摘要，事件只做字段补丁。 */
const tasksById = shallowRef<Map<string, TaskSummary>>(new Map())

/** 进行中的任务视图：由归一化表派生，不再每次事件重新拉整页任务。 */
const activeTasks = computed<TaskSummary[]>(() => {
    const result: TaskSummary[] = []
    for (const task of tasksById.value.values()) {
        if (activeStatuses.has(task.status)) {
            result.push(task)
        }
    }
    return result
})

/** 请求序号：连续刷新时丢弃过期响应。 */
let requestId = 0
/** 正在单条补拉的任务，避免同一新任务并发多个 getTask。 */
const loadingTasks = new Set<string>()

/**
 * 写入/更新一条任务摘要；原地修改 Map 后显式触发更新，避免每个进度事件都复制整张表。
 *
 * @param task 任务摘要
 * @returns 无
 */
function upsertTask(task: TaskSummary): void {
    const map = tasksById.value
    map.set(task.id, task)
    // 控制归一化表规模：超出上限时优先移除最早的终态任务。
    if (map.size > 256) {
        for (const [id, item] of map) {
            if (!activeStatuses.has(item.status) && id !== task.id) {
                map.delete(id)
                break
            }
        }
    }
    triggerRef(tasksById)
}

/**
 * 用列表结果重置归一化表。
 *
 * @param items 任务摘要列表
 * @returns 无
 */
export function seedTaskStore(items: readonly TaskSummary[]): void {
    const next = new Map<string, TaskSummary>()
    for (const task of items) {
        next.set(task.id, task)
    }
    tasksById.value = next
}

/**
 * 读取单条任务并补进归一化表；用于事件先于列表到达的新任务。
 *
 * @param taskId 任务 ID
 * @returns 无
 */
async function hydrateTask(taskId: string): Promise<void> {
    if (loadingTasks.has(taskId)) {
        return
    }
    loadingTasks.add(taskId)
    try {
        const task = await getTask(taskId)
        if (activeStatuses.has(task.status) || !tasksById.value.has(taskId)) {
            upsertTask(task)
        }
    } catch {
        // 任务可能已被清理或内核暂不可用：保留现有事件状态即可。
    } finally {
        loadingTasks.delete(taskId)
    }
}

/**
 * 把任务事件作为增量补丁应用到归一化表。
 *
 * 已知任务直接改状态/进度；未知任务按需补拉单条，避免高频进度触发整页列表查询。
 *
 * @param event 任务事件
 * @returns 无
 */
export function applyTaskEvent(event: TaskStatusEvent | TaskProgressEvent): void {
    const current = tasksById.value.get(event.taskId)
    if (!current) {
        if (event.type === 'task.status') {
            if (activeStatuses.has(event.status)) {
                void hydrateTask(event.taskId)
            }
            return
        }
        void hydrateTask(event.taskId)
        return
    }
    if (event.type === 'task.status') {
        upsertTask({ ...current, status: event.status })
        if (!activeStatuses.has(event.status)) {
            return
        }
        return
    }
    const nextTotal = event.total > 0 ? event.total : current.total
    upsertTask({
        ...current,
        progress: event.completed,
        total: nextTotal,
        ...(event.current === undefined ? {} : { current: event.current }),
    })
}

/**
 * 判断是否已有活动任务；拖放、文件选择和按钮导入共用此守卫。
 *
 * @param type 任务类型（如 import）
 * @param albumId 可选相册 ID
 * @returns 存在排队/运行/暂停中的同类任务时为 true
 */
export function hasActiveTask(type: string, albumId?: number): boolean {
    for (const task of tasksById.value.values()) {
        if (
            task.type === type &&
            activeStatuses.has(task.status) &&
            (albumId === undefined || task.albumId === albumId)
        ) {
            return true
        }
    }
    return false
}

/**
 * 刷新进行中任务种子。
 *
 * @returns 无
 */
export async function refreshTaskIndicator(): Promise<void> {
    const current = ++requestId
    try {
        const page = await listTasks(undefined, undefined, 100)
        if (current !== requestId) {
            return
        }
        seedTaskStore(page.items)
    } catch {
        // 引擎未就绪或暂时断开时保留上一次结果，悬浮按钮不闪。
    }
}

/**
 * 读取进行中任务。
 *
 * @returns 任务列表与刷新函数
 */
export function useTaskIndicator(): {
    /** 进行中的任务 */
    activeTasks: typeof activeTasks
    /** 手动刷新 */
    refresh: typeof refreshTaskIndicator
} {
    return { activeTasks, refresh: refreshTaskIndicator }
}
