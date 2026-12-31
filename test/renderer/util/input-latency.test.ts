import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    getInputLatencySnapshot,
    installInputLatencyMonitor,
    percentileOf,
    resetInputLatencySamples,
} from '../../../src/renderer/util/input-latency.ts'

afterEach(() => {
    vi.unstubAllGlobals()
    resetInputLatencySamples()
})

describe('输入延迟采样', () => {
    it('分位数计算覆盖空数组与边界', () => {
        expect(percentileOf([], 0.75)).toBe(0)
        expect(percentileOf([10, 20, 30, 40], 0.75)).toBe(30)
        expect(percentileOf([40, 10, 30, 20], 0.5)).toBe(20)
    })

    it('默认关闭时只返回空清理函数且保留空快照', () => {
        const dispose = installInputLatencyMonitor(false)
        expect(getInputLatencySnapshot()).toEqual({
            samples: 0,
            interactionSamples: 0,
            slowInteractions: 0,
            p75: 0,
            max: 0,
            firstInputs: 0,
            firstInputP75: 0,
            longTasks: 0,
        })
        dispose()
    })

    it('event 观察使用 16ms 门槛，统计慢交互并采集 first-input', () => {
        const observers: Array<{
            callback: (list: { getEntries: () => Array<{ duration: number }> }) => void
            options: PerformanceObserverInit
            disconnected: boolean
        }> = []
        class FakePerformanceObserver {
            static supportedEntryTypes = ['event', 'first-input', 'longtask']
            private readonly record: (typeof observers)[number]
            constructor(
                callback: (list: { getEntries: () => Array<{ duration: number }> }) => void,
            ) {
                this.record = { callback, options: {}, disconnected: false }
                observers.push(this.record)
            }
            observe(options: PerformanceObserverInit): void {
                this.record.options = options
            }
            disconnect(): void {
                this.record.disconnected = true
            }
        }
        vi.stubGlobal('PerformanceObserver', FakePerformanceObserver)
        const dispose = installInputLatencyMonitor(true)
        expect(observers[0]?.options).toMatchObject({
            type: 'event',
            buffered: true,
            durationThreshold: 16,
        })
        observers[0]?.callback({ getEntries: () => [{ duration: 20 }, { duration: 240 }] })
        observers
            .find((item) => item.options.type === 'first-input')
            ?.callback({
                getEntries: () => [{ duration: 42 }],
            })
        expect(getInputLatencySnapshot()).toMatchObject({
            samples: 2,
            interactionSamples: 2,
            slowInteractions: 1,
            firstInputs: 1,
            firstInputP75: 42,
        })
        dispose()
        expect(observers.every((item) => item.disconnected)).toBe(true)
    })

    it('不支持 durationThreshold 的浏览器退回普通 event 观察', () => {
        const options: PerformanceObserverInit[] = []
        let eventObserveCount = 0
        class LegacyPerformanceObserver {
            static supportedEntryTypes = ['event']
            observe(init: PerformanceObserverInit): void {
                options.push(init)
                if (init.type === 'event') {
                    eventObserveCount += 1
                    if (eventObserveCount === 1) {
                        throw new TypeError('durationThreshold unsupported')
                    }
                }
            }
            disconnect(): void {}
        }
        vi.stubGlobal('PerformanceObserver', LegacyPerformanceObserver)
        const dispose = installInputLatencyMonitor(true)
        expect(options.at(-1)).toMatchObject({ type: 'event', buffered: true })
        expect(options.at(-1)).not.toHaveProperty('durationThreshold')
        dispose()
    })
})
