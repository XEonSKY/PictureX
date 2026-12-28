import { afterEach, describe, expect, it } from 'vitest'
import {
    resetDimensionQueue,
    scheduleDimensionProbe,
    waitForDimensionProbes,
} from '../../../../src/main/domain/dimension-queue.ts'

afterEach(async () => {
    await waitForDimensionProbes()
    resetDimensionQueue()
})

describe('后台尺寸探测调度', () => {
    it('同一 key 去重、最多两路并发并继续排空', async () => {
        const releases: Array<() => void> = []
        let started = 0
        const task = (): Promise<void> =>
            new Promise<void>((resolve) => {
                started += 1
                releases.push(resolve)
            })
        expect(scheduleDimensionProbe('a', task)).toBe(true)
        expect(scheduleDimensionProbe('a', task)).toBe(false)
        expect(scheduleDimensionProbe('b', task)).toBe(true)
        expect(scheduleDimensionProbe('c', task)).toBe(true)
        expect(started).toBe(2)
        releases.shift()?.()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(started).toBe(3)
        releases.splice(0).forEach((release) => release())
        await waitForDimensionProbes()
        expect(started).toBe(3)
        // 完成后同 key 可以再次排队（下次列表访问会重新补齐）。
        expect(scheduleDimensionProbe('a', async () => undefined)).toBe(true)
    })
})
