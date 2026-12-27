/**
 * 异步工具。
 */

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
