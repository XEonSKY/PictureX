/** 触发实时刷新的引擎事件类型：任务开始、进度与结束都会改变作品数。 */
const LIVE_EVENT_TYPES = new Set(['task.progress', 'task.status'])

/** 实时刷新的节流间隔：批量任务会连发大量事件，逐条查库会拖慢同步。 */
export const LIVE_COUNTS_INTERVAL_MS = 3_000

/** 实时刷新触发器的依赖。 */
export interface LiveCountsOptions {
    /** 刷新动作：读取作品数与聚合计数 */
    refresh: () => void | Promise<void>
    /** 是否允许刷新；返回 false 时事件被忽略（首屏未就绪、组件已卸载等） */
    enabled: () => boolean
    /** 节流间隔毫秒，默认 {@link LIVE_COUNTS_INTERVAL_MS} */
    intervalMs?: number
    /** 注入时钟 */
    now?: () => number
}

/**
 * 创建「任务进行中实时刷新计数」的事件处理器。
 *
 * 同步任务只写库、不广播插件事件，首页不盯任务事件的话，作品数要等任务结束
 * 才会变，用户看到的就是「同步了但数量没涨」。这里按固定间隔节流，既保证数字
 * 跟着进度走，又不让每次进度事件都去查库。
 *
 * @param options 刷新依赖
 * @returns 引擎事件处理器
 */
export function createLiveCountsHandler(
    options: LiveCountsOptions,
): (event: { readonly type: string }) => void {
    const intervalMs = options.intervalMs ?? LIVE_COUNTS_INTERVAL_MS
    const now = options.now ?? Date.now
    let lastAt = Number.NEGATIVE_INFINITY
    return (event) => {
        if (!LIVE_EVENT_TYPES.has(event.type) || !options.enabled()) {
            return
        }
        const stamp = now()
        if (stamp - lastAt < intervalMs) {
            return
        }
        lastAt = stamp
        void options.refresh()
    }
}
