import { describe, expect, it } from 'vitest'
import { createSerialTask } from '../../../src/renderer/util/serial-task.ts'

/**
 * 生成可手动完成的 Promise。
 *
 * @returns 控制器与 Promise
 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => {}
    const promise = new Promise<void>((settle) => {
        resolve = settle
    })
    return { promise, resolve }
}

describe('串行任务', () => {
    it('运行期间的请求合并为结束后再跑一次', async () => {
        const gate = deferred()
        let runs = 0
        let concurrent = 0
        let maxConcurrent = 0
        const run = createSerialTask(async () => {
            runs += 1
            concurrent += 1
            maxConcurrent = Math.max(maxConcurrent, concurrent)
            if (runs === 1) {
                await gate.promise
            }
            concurrent -= 1
        })

        const first = run()
        const second = run()
        const third = run()
        expect(runs).toBe(1)

        gate.resolve()
        await Promise.all([first, second, third])

        // 三次触发只产生两次执行：第一次 + 合并后的一次。
        expect(runs).toBe(2)
        expect(maxConcurrent).toBe(1)
    })

    it('任务抛错后等待者仍会结束，后续请求继续执行', async () => {
        let runs = 0
        const run = createSerialTask(async () => {
            runs += 1
            if (runs === 1) {
                throw new Error('boom')
            }
        })

        await expect(run()).rejects.toThrow('boom')
        await expect(run()).resolves.toBeUndefined()
        expect(runs).toBe(2)
    })
})
