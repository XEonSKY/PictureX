/**
 * 异步工具。
 */

/**
 * 等待指定毫秒。
 *
 * 模块与导入路径需要同一份实现；各自手写 `new Promise(setTimeout)` 只会让
 * 超时语义与可测试性分叉。
 *
 * @param ms 等待时长
 * @returns 等待完成后兑现
 */
export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        globalThis.setTimeout(resolve, ms)
    })
}

/**
 * 让出一次事件循环，让主进程在长任务期间继续处理 IPC、窗口事件与协议请求。
 *
 * 纯同步的 SQLite 读写循环里 `await` 一个已兑现的 Promise 只会切到微任务队列，
 * 不会把控制权交还给 I/O 与定时器；需要显式让到下一个宏任务轮次。
 *
 * @returns 在下一个宏任务轮次兑现
 */
export function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
        globalThis.setImmediate(resolve)
    })
}

/**
 * 等待指定毫秒，可被取消信号提前中止。
 *
 * 同步任务在限流后需要自行等待上游冷却；直接调用 {@link sleep} 会让取消按钮在
 * 整个等待期间失效，因此等待与中止必须放在同一份实现里，由调用方按既有取消语义退出。
 *
 * @param ms 等待时长
 * @param signal 取消信号；已中止或等待期间中止时提前结束
 * @returns 完整等待后返回 true，被取消提前结束返回 false
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true) {
        return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
        const timer = globalThis.setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve(true)
        }, ms)
        const onAbort = (): void => {
            globalThis.clearTimeout(timer)
            resolve(false)
        }
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}
