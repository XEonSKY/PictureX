import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** 需要被包装的 console 方法。 */
const trackedMethods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'table'] as const

/** 用例开始前的原始 console 方法。 */
const savedConsole = new Map<string, unknown>()

/** 主进程日志桥接桩。 */
let logRendererConsole: ReturnType<typeof vi.fn>

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    vi.resetModules()
    savedConsole.clear()
    for (const method of trackedMethods) {
        const current = (console as unknown as Record<string, unknown>)[method]
        if (typeof current === 'function') {
            savedConsole.set(method, current)
            ;(console as unknown as Record<string, unknown>)[method] = vi.fn()
        }
    }
    logRendererConsole = vi.fn()
    Object.defineProperty(window, 'picturex', {
        configurable: true,
        value: { app: { logRendererConsole } },
    })
})

afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    for (const [method, original] of savedConsole) {
        ;(console as unknown as Record<string, unknown>)[method] = original
    }
    savedConsole.clear()
    Reflect.deleteProperty(window, 'picturex')
})

describe('installConsoleForwarding 限流', () => {
    it('窗口内超限后折叠，窗口结束补发摘要且本地输出不变', async () => {
        const localLog = console.log as unknown as ReturnType<typeof vi.fn>
        const { installConsoleForwarding } =
            await import('../../../src/renderer/util/console-forward')
        installConsoleForwarding()

        for (let index = 0; index < 15; index += 1) {
            console.log('msg', index)
        }
        expect(logRendererConsole).toHaveBeenCalledTimes(10)
        expect(logRendererConsole).toHaveBeenNthCalledWith(1, { level: 'info', message: 'msg 0' })
        expect(localLog).toHaveBeenCalledTimes(15)

        vi.advanceTimersByTime(1_000)
        expect(logRendererConsole).toHaveBeenCalledTimes(11)
        expect(logRendererConsole).toHaveBeenLastCalledWith({
            level: 'info',
            message: '[console 限流] 1000ms 内已折叠 5 条 info 日志',
        })
    })

    it('窗口结束后恢复配额，级别之间互不影响', async () => {
        const { installConsoleForwarding } =
            await import('../../../src/renderer/util/console-forward')
        installConsoleForwarding()

        for (let index = 0; index < 10; index += 1) {
            console.log('fill', index)
        }
        expect(logRendererConsole).toHaveBeenCalledTimes(10)

        // info 已用尽不该影响 warn 的独立窗口。
        console.warn('still-forwarded')
        expect(logRendererConsole).toHaveBeenLastCalledWith({
            level: 'warn',
            message: 'still-forwarded',
        })

        vi.advanceTimersByTime(1_000)
        console.log('after-window')
        expect(logRendererConsole).toHaveBeenLastCalledWith({
            level: 'info',
            message: 'after-window',
        })
    })

    it('桥接不可用时直接跳过且不影响本地输出', async () => {
        Reflect.deleteProperty(window, 'picturex')
        const localLog = console.log as unknown as ReturnType<typeof vi.fn>
        const { installConsoleForwarding } =
            await import('../../../src/renderer/util/console-forward')
        installConsoleForwarding()

        expect(() => console.log('no-bridge')).not.toThrow()
        expect(localLog).toHaveBeenCalledWith('no-bridge')
    })
})
