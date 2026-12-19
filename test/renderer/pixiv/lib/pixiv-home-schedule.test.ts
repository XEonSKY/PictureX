import { describe, expect, it, vi } from 'vitest'
import { scheduleDeferredTask } from '../../../../src/renderer/pixiv/lib/pixiv-home-schedule'

describe('scheduleDeferredTask', () => {
    it('优先使用空闲回调，并带上最长等待时间', () => {
        const task = vi.fn()
        let idleCallback: (() => void) | undefined
        const requestIdleCallback = vi.fn((callback: () => void) => {
            idleCallback = callback
            return 7
        })
        scheduleDeferredTask(task, {
            host: {
                requestIdleCallback,
                cancelIdleCallback: vi.fn(),
                setTimeout: vi.fn(),
                clearTimeout: vi.fn(),
            },
        })
        expect(requestIdleCallback).toHaveBeenCalledWith(expect.any(Function), { timeout: 600 })
        expect(task).not.toHaveBeenCalled()
        idleCallback?.()
        expect(task).toHaveBeenCalledTimes(1)
    })

    it('没有空闲回调时退化为定时器，默认延迟 400ms', () => {
        const task = vi.fn()
        let timer: (() => void) | undefined
        const setTimeoutStub = vi.fn((callback: () => void) => {
            timer = callback
            return 11
        })
        scheduleDeferredTask(task, {
            host: {
                requestIdleCallback: undefined,
                cancelIdleCallback: undefined,
                setTimeout: setTimeoutStub,
                clearTimeout: vi.fn(),
            },
        })
        expect(setTimeoutStub).toHaveBeenCalledWith(expect.any(Function), 400)
        expect(task).not.toHaveBeenCalled()
        timer?.()
        expect(task).toHaveBeenCalledTimes(1)
    })

    it('取消后任务不再执行，并清理已安排的句柄', () => {
        const task = vi.fn()
        let idleCallback: (() => void) | undefined
        const cancelIdleCallback = vi.fn()
        const cancel = scheduleDeferredTask(task, {
            host: {
                requestIdleCallback: (callback: () => void) => {
                    idleCallback = callback
                    return 3
                },
                cancelIdleCallback,
                setTimeout: vi.fn(),
                clearTimeout: vi.fn(),
            },
        })
        cancel()
        cancel()
        expect(cancelIdleCallback).toHaveBeenCalledWith(3)
        idleCallback?.()
        expect(task).not.toHaveBeenCalled()
    })

    it('定时器分支取消时清理定时器句柄', () => {
        const task = vi.fn()
        const clearTimeoutStub = vi.fn()
        const cancel = scheduleDeferredTask(task, {
            delayMs: 300,
            host: {
                requestIdleCallback: undefined,
                cancelIdleCallback: undefined,
                setTimeout: () => 21,
                clearTimeout: clearTimeoutStub,
            },
        })
        cancel()
        expect(clearTimeoutStub).toHaveBeenCalledWith(21)
    })
})
