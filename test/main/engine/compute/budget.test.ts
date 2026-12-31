import { describe, expect, it } from 'vitest'
import { ComputeBudget } from '../../../../src/main/compute/budget.ts'

/** 创建可手动完成的 Promise。 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => undefined
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

describe('全局计算预算', () => {
    it('跨多个调用共享并发上限，完成后再放行排队任务', async () => {
        const budget = new ComputeBudget(2)
        const gates = [deferred(), deferred(), deferred()]
        const tasks = gates.map((gate) => budget.run(() => gate.promise))
        await Promise.resolve()
        expect(budget.snapshot()).toEqual({ active: 2, queued: 1, limit: 2 })
        gates[0]?.resolve()
        await tasks[0]
        await Promise.resolve()
        expect(budget.snapshot()).toEqual({ active: 2, queued: 0, limit: 2 })
        gates[1]?.resolve()
        gates[2]?.resolve()
        await Promise.all(tasks)
        expect(budget.snapshot()).toEqual({ active: 0, queued: 0, limit: 2 })
    })

    it('排队中取消立即拒绝且不占预算', async () => {
        const budget = new ComputeBudget(1)
        const gate = deferred()
        const first = budget.run(() => gate.promise)
        const controller = new AbortController()
        const second = budget.run(() => Promise.resolve('never'), controller.signal)
        controller.abort()
        await expect(second).rejects.toThrow('已取消')
        expect(budget.snapshot()).toEqual({ active: 1, queued: 0, limit: 1 })
        gate.resolve()
        await first
    })
})
