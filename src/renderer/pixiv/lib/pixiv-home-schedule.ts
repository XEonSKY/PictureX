/** 延迟任务宿主：默认取全局定时器，测试可注入替身。 */
export interface DeferredTaskHost {
    /** 浏览器空闲回调；不存在时退化为定时器 */
    requestIdleCallback?: (callback: () => void, options: { timeout: number }) => number
    /** 取消空闲回调 */
    cancelIdleCallback?: (handle: number) => void
    /** 定时器 */
    setTimeout: (callback: () => void, delayMs: number) => unknown
    /** 清除定时器 */
    clearTimeout: (handle: unknown) => void
}

/** 延迟任务选项。 */
export interface DeferredTaskOptions {
    /** 退化为定时器时的延迟，默认 400ms，落在 300–600ms 区间 */
    delayMs?: number
    /** 空闲回调最长等待时间，默认 600ms */
    idleTimeoutMs?: number
    /** 定时器宿主；省略时使用全局实现 */
    host?: Partial<DeferredTaskHost>
}

/** 默认延迟（毫秒）。 */
const DEFAULT_DELAY_MS = 400
/** 默认空闲回调超时（毫秒）。 */
const DEFAULT_IDLE_TIMEOUT_MS = 600

/**
 * 安排一次延迟任务：优先在浏览器空闲时执行，不支持时退化为定时器。
 *
 * 首页用它在首屏稳定且发现条进入视口后再发起在线请求，避免在线推荐与首页统计
 * 抢同一批 IPC/代理；返回值用于卸载或条件变化时取消，任务不会被迟到执行。
 *
 * @param task 要执行的任务
 * @param options 延迟、空闲超时与定时器宿主
 * @returns 取消函数；重复调用无副作用
 */
export function scheduleDeferredTask(
    task: () => void,
    options: DeferredTaskOptions = {},
): () => void {
    const host: DeferredTaskHost = {
        setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
        clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
        ...options.host,
    }
    const delayMs = options.delayMs ?? DEFAULT_DELAY_MS
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    let cancelled = false
    let cancelHandle: () => void
    if (typeof host.requestIdleCallback === 'function') {
        const handle = host.requestIdleCallback(
            () => {
                if (!cancelled) {
                    task()
                }
            },
            { timeout: idleTimeoutMs },
        )
        cancelHandle = () => {
            if (typeof host.cancelIdleCallback === 'function') {
                host.cancelIdleCallback(handle)
            }
        }
    } else {
        const handle = host.setTimeout(() => {
            if (!cancelled) {
                task()
            }
        }, delayMs)
        cancelHandle = () => host.clearTimeout(handle)
    }
    return () => {
        if (cancelled) {
            return
        }
        cancelled = true
        cancelHandle()
    }
}
