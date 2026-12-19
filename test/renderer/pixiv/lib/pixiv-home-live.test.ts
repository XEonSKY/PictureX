import { describe, expect, it, vi } from 'vitest'
import { createLiveCountsHandler } from '../../../../src/renderer/pixiv/lib/pixiv-home-live.ts'

describe('首页实时计数刷新', () => {
    it('任务事件按间隔节流，其它事件忽略', () => {
        let clock = 0
        const refresh = vi.fn()
        const handler = createLiveCountsHandler({
            refresh,
            enabled: () => true,
            intervalMs: 3_000,
            now: () => clock,
        })

        handler({ type: 'task.progress' })
        expect(refresh).toHaveBeenCalledTimes(1)

        clock = 1_000
        handler({ type: 'task.progress' })
        expect(refresh).toHaveBeenCalledTimes(1)

        clock = 3_000
        handler({ type: 'task.status' })
        expect(refresh).toHaveBeenCalledTimes(2)

        handler({ type: 'module.loaded' })
        expect(refresh).toHaveBeenCalledTimes(2)
    })

    it('enabled 返回 false 时完全不刷新', () => {
        const refresh = vi.fn()
        const handler = createLiveCountsHandler({
            refresh,
            enabled: () => false,
            intervalMs: 0,
        })

        handler({ type: 'task.progress' })
        expect(refresh).not.toHaveBeenCalled()
    })
})
