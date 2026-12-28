/** 延迟后台装配的最小窗口接口。 */
export interface FirstFrameWindow {
    /** 窗口是否已销毁 */
    isDestroyed(): boolean
    /** 窗口是否已显示 */
    isVisible(): boolean
    /** 等待首次可显示事件 */
    once(event: 'ready-to-show', listener: () => void): unknown
}

/**
 * 在主窗口首帧显示后的空闲延迟执行任务；不可见时先等 `ready-to-show`。
 *
 * @param window 主窗口；null 时立即按延迟调度
 * @param delayMs 首帧后的空闲延迟
 * @param task 待执行任务
 * @returns 取消函数
 */
export function scheduleAfterFirstFrame(
    window: FirstFrameWindow | null,
    delayMs: number,
    task: () => void,
): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null
    let cancelled = false
    const schedule = (): void => {
        if (cancelled) return
        timer = setTimeout(() => {
            timer = null
            if (!cancelled) task()
        }, delayMs)
        timer.unref?.()
    }
    if (window !== null && !window.isDestroyed() && !window.isVisible()) {
        window.once('ready-to-show', schedule)
    } else {
        schedule()
    }
    return () => {
        cancelled = true
        if (timer !== null) {
            clearTimeout(timer)
            timer = null
        }
    }
}
