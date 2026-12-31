/**
 * 异步工具：直接复用 Node 内置 timers/promises。
 *
 * 纯同步的 SQLite 读写循环里 `await` 一个已兑现的 Promise 只会切到微任务队列，
 * 不会把控制权交还给 I/O 与定时器；需要显式让到下一个宏任务轮次。
 */
export { setImmediate as yieldToEventLoop } from 'node:timers/promises'
