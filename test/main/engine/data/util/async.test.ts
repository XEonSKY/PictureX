import { describe, expect, it } from 'vitest'
import { sleepAbortable } from '../../../../../src/main/engine/data/util/async.ts'

describe('sleepAbortable', () => {
    it('完整等待后返回 true', async () => {
        await expect(sleepAbortable(5)).resolves.toBe(true)
    })

    it('等待期间取消时立即返回 false', async () => {
        const controller = new AbortController()
        const startedAt = Date.now()
        globalThis.setTimeout(() => controller.abort(), 10)

        await expect(sleepAbortable(5_000, controller.signal)).resolves.toBe(false)
        expect(Date.now() - startedAt).toBeLessThan(1_000)
    })

    it('信号已中止时不再进入等待', async () => {
        const controller = new AbortController()
        controller.abort()

        await expect(sleepAbortable(5_000, controller.signal)).resolves.toBe(false)
    })
})
