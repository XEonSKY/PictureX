import { describe, expect, it } from 'vitest'
import {
    resetActiveDeviceProfileForTests,
    resolveDeviceProfile,
} from '../../../../../src/main/data/io/device-profile.ts'
import {
    IoTaskScheduler,
    ioBudgetSnapshot,
    readOrderedByOffset,
    runWithIoBudget,
} from '../../../../../src/main/data/io/scheduler.ts'

function deferred<T>(): {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason: unknown) => void
} {
    let resolve: (value: T) => void = () => undefined
    let reject: (reason: unknown) => void = () => undefined
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

describe('I/O 调度器', () => {
    it('按介质并发位限制任务，并在完成后继续队列', async () => {
        const scheduler = new IoTaskScheduler(resolveDeviceProfile('hdd'))
        const first = deferred<string>()
        const second = deferred<string>()
        const firstTask = scheduler.schedule('batch', async () => first.promise)
        const secondTask = scheduler.schedule('batch', async () => second.promise)
        expect(scheduler.snapshot().batch).toEqual({ queued: 1, running: 1 })

        first.resolve('a')
        expect(await firstTask).toBe('a')
        expect(scheduler.snapshot().batch).toEqual({ queued: 0, running: 1 })
        second.resolve('b')
        expect(await secondTask).toBe('b')
        expect(scheduler.snapshot().batch).toEqual({ queued: 0, running: 0 })
    })

    it('前台忙时维护任务暂停，交互任务仍可立即运行', async () => {
        const scheduler = new IoTaskScheduler(resolveDeviceProfile('hdd'))
        scheduler.setForegroundBusy(true)
        const maintenance = scheduler.schedule('maintenance', async () => 'm')
        await expect(scheduler.schedule('interactive', async () => 'i')).resolves.toBe('i')
        expect(scheduler.snapshot().maintenance).toEqual({ queued: 1, running: 0 })
        scheduler.setForegroundBusy(false)
        await expect(maintenance).resolves.toBe('m')
    })

    it('取消排队任务会立即拒绝并移出队列', async () => {
        const scheduler = new IoTaskScheduler(resolveDeviceProfile('hdd'))
        const blocker = deferred<undefined>()
        const running = scheduler.schedule('batch', async () => blocker.promise)
        const controller = new AbortController()
        const cancelled = scheduler.schedule('batch', async () => 'never', {
            signal: controller.signal,
        })
        controller.abort()
        await expect(cancelled).rejects.toThrow(/已取消/)
        expect(scheduler.snapshot().batch.queued).toBe(0)
        blocker.resolve(undefined)
        await running
    })

    it('按偏移排序读取但返回输入顺序的结果', async () => {
        const reads: number[] = []
        const result = await readOrderedByOffset(
            [
                { offset: 300, name: 'c' },
                { offset: 100, name: 'a' },
                { offset: 200, name: 'b' },
            ],
            async (entry) => {
                reads.push(entry.offset)
                return entry.name
            },
        )
        expect(reads).toEqual([100, 200, 300])
        expect(result).toEqual(['c', 'a', 'b'])
    })

    it('操作级预算耗尽时任务排队等待下一窗口，并记录超限次数', async () => {
        const scheduler = new IoTaskScheduler(resolveDeviceProfile('hdd'), {
            maintenance: { windowMs: 40, maxOperations: 2 },
        })
        const startedAt: number[] = []
        const clock = performance.now()
        const tasks = Array.from({ length: 3 }, (_unused, index) =>
            scheduler.schedule('maintenance', async () => {
                startedAt.push(performance.now() - clock)
                return index
            }),
        )
        // 前两个在同一窗口内立即启动，第三个被预算挡住等待窗口重置。
        const results = await Promise.all(tasks)
        expect(results).toEqual([0, 1, 2])
        expect(startedAt[0]).toBeLessThan(20)
        expect(startedAt[1]).toBeLessThan(20)
        expect(startedAt[2]).toBeGreaterThanOrEqual(25)
        const snapshot = scheduler.budgetSnapshot()
        expect(snapshot.maintenance.exceeded).toBeGreaterThanOrEqual(1)
        expect(snapshot.maintenance.maxOperations).toBe(2)
        expect(snapshot.maintenance.windowMs).toBe(40)
    })

    it('预算窗口内的交互任务不被推迟', async () => {
        const scheduler = new IoTaskScheduler(resolveDeviceProfile('ssd'))
        const clock = performance.now()
        const results = await Promise.all(
            Array.from({ length: 8 }, (_unused, index) =>
                scheduler.schedule('interactive', async () => index),
            ),
        )
        expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
        // 交互预算默认 16ms/16 次，8 个任务应在同一窗口内完成。
        expect(performance.now() - clock).toBeLessThan(200)
        const snapshot = scheduler.budgetSnapshot()
        expect(snapshot.interactive.exceeded).toBe(0)
    })

    it('共享调度器提供预算快照，取消信号仍能拒绝排队任务', async () => {
        resetActiveDeviceProfileForTests('hdd')
        const value = await runWithIoBudget('maintenance', async () => 'done')
        expect(value).toBe('done')
        const snapshot = ioBudgetSnapshot()
        expect(snapshot.maintenance.windowMs).toBe(100)
        expect(snapshot.interactive.windowMs).toBe(16)
        const controller = new AbortController()
        controller.abort()
        await expect(
            runWithIoBudget('maintenance', async () => 'never', { signal: controller.signal }),
        ).rejects.toThrow(/已取消/)
        resetActiveDeviceProfileForTests()
    })
})
