import type { EngineEvent } from '../contracts'
import { applyTaskEvent } from './task-indicator'

/** 最近应用的主进程事件 revision；0 表示尚未收到任何事件。 */
let lastRevision = 0
/** revision 出现缺口时的重同步监听器。 */
const gapListeners = new Set<() => void>()

/**
 * 订阅事件 revision 缺口；渲染层据此做一次定向重同步。
 *
 * @param listener 缺口回调
 * @returns 取消订阅函数
 */
export function onKernelEventGap(listener: () => void): () => void {
    gapListeners.add(listener)
    return () => {
        gapListeners.delete(listener)
    }
}

/**
 * 记录事件 revision 并检测缺口。
 *
 * @param event 内核事件
 * @returns 检测到缺口时为 true
 */
function trackKernelEventRevision(event: EngineEvent): boolean {
    const revision = event.revision
    if (revision === undefined) {
        return false
    }
    let gap = false
    if (lastRevision > 0 && revision > lastRevision + 1) {
        gap = true
        for (const listener of gapListeners) {
            try {
                listener()
            } catch {
                // 监听器异常不影响其它订阅者。
            }
        }
    }
    if (revision > lastRevision) {
        lastRevision = revision
    }
    return gap
}

/**
 * 统一入口：更新 revision，并把任务类事件作为增量补丁应用到归一化 store。
 *
 * @param event 内核事件
 * @returns 是否检测到 revision 缺口
 */
export function ingestKernelEvent(event: EngineEvent): boolean {
    const gap = trackKernelEventRevision(event)
    if (event.type === 'task.progress' || event.type === 'task.status') {
        applyTaskEvent(event)
    }
    return gap
}
