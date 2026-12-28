import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    scheduleAfterFirstFrame,
    type FirstFrameWindow,
} from '../../src/main/background-schedule.ts'

afterEach(() => {
    vi.useRealTimers()
})

function fakeWindow(): FirstFrameWindow & { listeners: Array<() => void> } {
    const listeners: Array<() => void> = []
    return {
        listeners,
        isDestroyed: () => false,
        isVisible: () => listeners.length > 0,
        once: (_event, listener) => {
            listeners.push(listener)
        },
    }
}

describe('首帧后空闲调度', () => {
    it('不可见窗口等 ready-to-show 后再延迟执行', () => {
        vi.useFakeTimers()
        const window = fakeWindow()
        const task = vi.fn()
        scheduleAfterFirstFrame(window, 350, task)
        vi.advanceTimersByTime(1000)
        expect(task).not.toHaveBeenCalled()
        window.listeners.shift()?.()
        vi.advanceTimersByTime(349)
        expect(task).not.toHaveBeenCalled()
        vi.advanceTimersByTime(1)
        expect(task).toHaveBeenCalledTimes(1)
    })

    it('已显示窗口直接延迟，取消后不再执行', () => {
        vi.useFakeTimers()
        const task = vi.fn()
        const cancel = scheduleAfterFirstFrame(
            { isDestroyed: () => false, isVisible: () => true, once: () => undefined },
            350,
            task,
        )
        vi.advanceTimersByTime(100)
        cancel()
        vi.advanceTimersByTime(1000)
        expect(task).not.toHaveBeenCalled()
    })
})
