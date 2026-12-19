import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    advancePixivOnlineHealth,
    createPixivOnlineHealth,
    getPixivOnlineHealth,
    registerPixivFallbackHandler,
    reportPixivOnlineFailure,
    reportPixivOnlineSuccess,
    resetPixivOnlineHealth,
} from '../../../../src/renderer/pixiv/lib/pixiv-online-health'

describe('pixiv-online-health', () => {
    beforeEach(() => {
        resetPixivOnlineHealth()
    })

    it('连续失败达到阈值才触发回落', () => {
        expect(reportPixivOnlineFailure()).toBe(false)
        expect(reportPixivOnlineFailure()).toBe(false)
        expect(reportPixivOnlineFailure()).toBe(true)
        expect(getPixivOnlineHealth()).toEqual({ failures: 3, fired: true })
    })

    it('成功一次即清零连续失败', () => {
        reportPixivOnlineFailure()
        reportPixivOnlineFailure()
        reportPixivOnlineSuccess()
        expect(getPixivOnlineHealth()).toEqual({ failures: 0, fired: false })
        expect(reportPixivOnlineFailure()).toBe(false)
    })

    it('同一轮连续失败只触发一次，重置后可再次触发', () => {
        reportPixivOnlineFailure()
        reportPixivOnlineFailure()
        expect(reportPixivOnlineFailure()).toBe(true)
        expect(reportPixivOnlineFailure()).toBe(false)
        resetPixivOnlineHealth()
        expect(reportPixivOnlineFailure()).toBe(false)
        reportPixivOnlineFailure()
        expect(reportPixivOnlineFailure()).toBe(true)
    })

    it('纯函数推进状态并调用一次性回调', () => {
        const handler = vi.fn()
        const stop = registerPixivFallbackHandler(handler)
        const first = advancePixivOnlineHealth(createPixivOnlineHealth(), 'failure')
        expect(first.trigger).toBe(false)
        expect(first.state.failures).toBe(1)
        reportPixivOnlineFailure()
        reportPixivOnlineFailure()
        reportPixivOnlineFailure()
        expect(handler).toHaveBeenCalledTimes(1)
        reportPixivOnlineFailure()
        expect(handler).toHaveBeenCalledTimes(1)
        stop()
        resetPixivOnlineHealth()
        // 注销后计数仍会触发，但没有回调可执行。
        reportPixivOnlineFailure()
        reportPixivOnlineFailure()
        expect(reportPixivOnlineFailure()).toBe(true)
        expect(handler).toHaveBeenCalledTimes(1)
    })
})
