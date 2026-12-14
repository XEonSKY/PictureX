/**
 * 串行执行器。
 *
 * 同一个任务在同一时刻只跑一份；运行期间到来的新请求不会并发执行，而是合并为
 * 「当前这次结束后再跑一次」，后来者的请求总是最后一个被处理的那次任务看到。
 *
 * 适合自动保存这类场景：连续改动会高频触发，但真正写盘必须串行，且最终状态要落盘。
 */

/**
 * 把任务包装成串行执行器。
 *
 * @param task 需要串行的异步任务
 * @returns 触发函数；返回的 Promise 在「本次或下一轮」任务执行完成后 resolve
 */
export function createSerialTask(task: () => Promise<void>): () => Promise<void> {
    let busy = false
    let queued = false
    let waiters: (() => void)[] = []

    /**
     * 释放所有等待者；任务抛错时也要唤醒，否则调用方会一直挂起。
     *
     * @returns 无
     */
    const releaseWaiters = (): void => {
        const pending = waiters
        waiters = []
        for (const resolve of pending) {
            resolve()
        }
    }

    return async (): Promise<void> => {
        if (busy) {
            queued = true
            await new Promise<void>((resolve) => {
                waiters.push(resolve)
            })
            return
        }
        busy = true
        try {
            do {
                queued = false
                await task()
            } while (queued)
        } finally {
            busy = false
            releaseWaiters()
        }
    }
}
