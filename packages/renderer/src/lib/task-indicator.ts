import { ref } from 'vue'
import type { TaskSummary } from '@picturex/contracts'
import { listTasks } from './engine'

/** 仍在进行中的任务状态：只有这些状态才显示悬浮入口。 */
const activeStatuses = new Set<TaskSummary['status']>(['pending', 'running', 'paused'])

/** 进行中的任务快照；多个页面共享同一份。 */
const activeTasks = ref<TaskSummary[]>([])

/** 最近一次读取的任务总数，供任务页之外的地方做轻量提示。 */
const totalTasks = ref(0)

/** 请求序号：连续刷新时丢弃过期响应。 */
let requestId = 0

/**
 * 刷新进行中任务。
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
        totalTasks.value = page.items.length
        activeTasks.value = page.items.filter((task) => activeStatuses.has(task.status))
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
    /** 最近一次读取到的任务条数 */
    totalTasks: typeof totalTasks
    /** 手动刷新 */
    refresh: typeof refreshTaskIndicator
} {
    return { activeTasks, totalTasks, refresh: refreshTaskIndicator }
}
