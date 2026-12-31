/** 后台尺寸探测任务调度：去重、并发上限与排队上限，失败静默交给下一次访问。 */
const maxConcurrent = 2
const maxPending = 256
const scheduledKeys = new Set<string>()
const pending: Array<() => Promise<void>> = []
let active = 0
const drainWaiters: Array<() => void> = []

function drain(): void {
    while (active < maxConcurrent && pending.length > 0) {
        const task = pending.shift()
        if (!task) break
        active += 1
        void task()
            .catch(() => undefined)
            .finally(() => {
                active -= 1
                drain()
            })
    }
    if (active === 0 && pending.length === 0 && drainWaiters.length > 0) {
        for (const resolve of drainWaiters.splice(0)) resolve()
    }
}

/**
 * 排入一个后台尺寸探测任务；同一 key 在途时忽略，队列满时丢弃（下次列表再补）。
 *
 * @param key 去重键（通常 albumId:seq）
 * @param task 探测与回写任务
 * @returns 是否成功排入
 */
export function scheduleDimensionProbe(key: string, task: () => Promise<void>): boolean {
    if (scheduledKeys.has(key)) return false
    if (active + pending.length >= maxConcurrent + maxPending) return false
    scheduledKeys.add(key)
    pending.push(async () => {
        try {
            await task()
        } finally {
            scheduledKeys.delete(key)
        }
    })
    drain()
    return true
}

/** 等待当前排队任务全部结束（测试/关闭前使用）。 */
export function waitForDimensionProbes(): Promise<void> {
    if (active === 0 && pending.length === 0) return Promise.resolve()
    return new Promise((resolve) => {
        drainWaiters.push(resolve)
    })
}

/** 清空队列状态（测试用）。 */
export function resetDimensionQueue(): void {
    pending.length = 0
    scheduledKeys.clear()
    for (const resolve of drainWaiters.splice(0)) resolve()
}
