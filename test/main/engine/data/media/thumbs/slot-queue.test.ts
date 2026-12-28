import { describe, expect, it } from 'vitest'
import {
    ThumbQueueAbortedError,
    ThumbQueueBusyError,
    ThumbSlotQueue,
} from '../../../../../../src/main/data/media/thumbs/slot-queue.ts'

/** 可手动放行的任务。 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve = (): void => undefined
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

/** 等待一个宏任务，让排队的微任务与 Promise 回调落地。 */
async function flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('ThumbSlotQueue 缩略图生成并发闸', () => {
    it('并发不超过上限，释放名额后按队列顺序继续', async () => {
        const queue = new ThumbSlotQueue(2, 8)
        const gates = [deferred(), deferred(), deferred()]
        let running = 0
        let peak = 0
        const tasks = gates.map((gate) =>
            queue.run(async () => {
                running += 1
                peak = Math.max(peak, running)
                await gate.promise
                running -= 1
            }),
        )
        await flush()
        expect(peak).toBe(2)
        expect(queue.activeCount).toBe(2)
        expect(queue.pendingCount).toBe(1)

        gates[0]!.resolve()
        await flush()
        expect(queue.activeCount).toBe(2)
        expect(queue.pendingCount).toBe(0)
        gates[1]!.resolve()
        gates[2]!.resolve()
        await Promise.all(tasks)
        expect(queue.activeCount).toBe(0)
    })

    it('排队中的请求被取消后立即出队，不占用后续任务名额', async () => {
        const queue = new ThumbSlotQueue(1, 4)
        const running = deferred()
        const first = queue.run(() => running.promise)
        const controller = new AbortController()
        let started = false
        const cancelled = queue.run(async () => {
            started = true
        }, controller.signal)
        const third = queue.run(async () => undefined)
        await flush()
        expect(queue.pendingCount).toBe(2)

        controller.abort()
        await expect(cancelled).rejects.toBeInstanceOf(ThumbQueueAbortedError)
        await flush()
        expect(started).toBe(false)
        expect(queue.pendingCount).toBe(1)

        running.resolve()
        await Promise.all([first, third])
        expect(started).toBe(false)
        expect(queue.activeCount).toBe(0)
    })

    it('等待队列满时拒绝新任务，已取消的等待者不计入上限', async () => {
        const queue = new ThumbSlotQueue(1, 1)
        const running = deferred()
        const first = queue.run(() => running.promise)
        const controller = new AbortController()
        const waiting = queue.run(async () => undefined, controller.signal)
        await flush()
        await expect(queue.run(async () => undefined)).rejects.toBeInstanceOf(ThumbQueueBusyError)

        controller.abort()
        await expect(waiting).rejects.toBeInstanceOf(ThumbQueueAbortedError)
        const next = queue.run(async () => undefined)
        running.resolve()
        await Promise.all([first, next])
        expect(queue.activeCount).toBe(0)
    })
})
