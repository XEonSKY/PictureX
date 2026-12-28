/**
 * IN-01：输入延迟与长任务采样。
 *
 * 仅在 localStorage 的 `px.perf.input=1` 时启用；采样结果保留在内存环形缓冲中，
 * 通过 `window.__PX_INPUT_METRICS__()` 读取，不写入磁盘，也不包含输入内容。
 */

/** 输入延迟与长任务快照。 */
export interface InputLatencySnapshot {
    /** event 条目样本数 */
    samples: number
    /** event 交互样本数（与 samples 同口径，便于 INP 录屏对照） */
    interactionSamples: number
    /** 超过 200ms 的慢交互数（event duration） */
    slowInteractions: number
    /** event duration P75（毫秒） */
    p75: number
    /** event duration 最大值（毫秒） */
    max: number
    /** first-input 样本数 */
    firstInputs: number
    /** first-input duration P75（毫秒） */
    firstInputP75: number
    /** 超过 50ms 的 longtask 数量 */
    longTasks: number
}

const maxSamples = 2000
const durations: number[] = []
const firstInputDurations: number[] = []
let longTaskCount = 0

/**
 * 计算排序后分位数；空数组返回 0。
 *
 * @param values 延迟样本
 * @param percentile 0–1 分位
 * @returns 分位值
 */
export function percentileOf(values: readonly number[], percentile: number): number {
    if (values.length === 0) {
        return 0
    }
    const sorted = [...values].sort((left, right) => left - right)
    const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * percentile))
    return sorted[index] ?? 0
}

/** 读取当前采样快照。 */
export function getInputLatencySnapshot(): InputLatencySnapshot {
    return {
        samples: durations.length,
        interactionSamples: durations.length,
        slowInteractions: durations.filter((duration) => duration >= 200).length,
        p75: percentileOf(durations, 0.75),
        max: durations.length === 0 ? 0 : Math.max(...durations),
        firstInputs: firstInputDurations.length,
        firstInputP75: percentileOf(firstInputDurations, 0.75),
        longTasks: longTaskCount,
    }
}

/** 清空模块内环形采样，供重新安装采样器与测试隔离。 */
export function resetInputLatencySamples(): void {
    durations.length = 0
    firstInputDurations.length = 0
    longTaskCount = 0
}

/**
 * 安装输入延迟采样；未启用或环境不支持时返回空清理函数。
 *
 * @param enabled 显式启用开关；省略时读取 localStorage 的 `px.perf.input`
 * @returns 卸载函数
 */
export function installInputLatencyMonitor(enabled?: boolean): () => void {
    const isEnabled =
        enabled ??
        (() => {
            try {
                return (
                    typeof localStorage !== 'undefined' &&
                    localStorage.getItem('px.perf.input') === '1'
                )
            } catch {
                return false
            }
        })()
    if (!isEnabled || typeof PerformanceObserver === 'undefined') {
        return () => undefined
    }
    resetInputLatencySamples()
    const supported = PerformanceObserver.supportedEntryTypes ?? []
    const observers: PerformanceObserver[] = []
    if (supported.includes('event')) {
        try {
            const observer = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    if (durations.length >= maxSamples) {
                        durations.shift()
                    }
                    durations.push(entry.duration)
                }
            })
            // Chromium 默认 durationThreshold=104ms，只会采到慢事件，P75 会被系统性抬高。
            // 16ms 覆盖一帧以上的交互样本；旧版不支持该选项时退回默认 observe。
            try {
                observer.observe({
                    type: 'event',
                    buffered: true,
                    durationThreshold: 16,
                } as PerformanceObserverInit)
            } catch {
                observer.observe({ type: 'event', buffered: true } as PerformanceObserverInit)
            }
            observers.push(observer)
        } catch {
            // 旧版 Chromium 不支持 event 类型。
        }
    }
    if (supported.includes('first-input')) {
        try {
            const observer = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    if (firstInputDurations.length >= maxSamples) {
                        firstInputDurations.shift()
                    }
                    firstInputDurations.push(entry.duration)
                }
            })
            try {
                observer.observe({ type: 'first-input', buffered: true } as PerformanceObserverInit)
            } catch {
                observer.observe({
                    entryTypes: ['first-input'],
                    buffered: true,
                } as PerformanceObserverInit)
            }
            observers.push(observer)
        } catch {
            // first-input 仅首次输入存在；不支持的版本跳过。
        }
    }
    if (supported.includes('longtask')) {
        try {
            const observer = new PerformanceObserver((list) => {
                longTaskCount += list.getEntries().filter((entry) => entry.duration >= 50).length
            })
            observer.observe({ type: 'longtask', buffered: true } as PerformanceObserverInit)
            observers.push(observer)
        } catch {
            // longtask 仅在支持的 Chromium 版本启用。
        }
    }
    const target = window as unknown as {
        __PX_INPUT_METRICS__?: () => InputLatencySnapshot
    }
    target.__PX_INPUT_METRICS__ = getInputLatencySnapshot
    return () => {
        for (const observer of observers) {
            observer.disconnect()
        }
        if (target.__PX_INPUT_METRICS__ === getInputLatencySnapshot) {
            delete target.__PX_INPUT_METRICS__
        }
    }
}
