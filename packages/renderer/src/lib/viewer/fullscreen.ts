import { ref, type Ref } from 'vue'

/** 窗口全屏钩子的可选行为。 */
export interface WindowFullscreenOptions {
    /** 全屏状态变化后的回调；用于收起顶部栏一类副作用。 */
    onChange?: (fullscreen: boolean) => void
}

/** 窗口全屏状态与操作。 */
export interface WindowFullscreen {
    /** 是否处于系统全屏 */
    readonly isFullscreen: Ref<boolean>
    /** 重新读取系统状态；只在变化时触发 onChange */
    readonly sync: () => Promise<boolean>
    /** 切换全屏并同步状态；平台拒绝时保持原状 */
    readonly toggle: () => Promise<boolean>
}

/**
 * 窗口全屏状态机。
 *
 * 查看器、独立查看器与视频播放器共用同一条路径：
 * 状态以主进程为准，渲染层只缓存并在变化时通知调用方。
 *
 * @param options 状态变化回调
 * @returns 全屏状态与操作
 */
export function useWindowFullscreen(options: WindowFullscreenOptions = {}): WindowFullscreen {
    const isFullscreen = ref(false)

    /**
     * 读取系统全屏状态。
     *
     * @returns 当前是否全屏
     */
    async function sync(): Promise<boolean> {
        try {
            const next = await window.picturex.window.isFullscreen()
            if (next !== isFullscreen.value) {
                isFullscreen.value = next
                options.onChange?.(next)
            }
            return next
        } catch {
            // 窗口正在销毁或平台不支持时按上一次状态处理。
            return isFullscreen.value
        }
    }

    /**
     * 切换全屏。
     *
     * @returns 切换后的全屏状态
     */
    async function toggle(): Promise<boolean> {
        try {
            await window.picturex.window.toggleFullscreen()
            return await sync()
        } catch {
            // 平台拒绝或窗口正在销毁时保持原状态。
            return isFullscreen.value
        }
    }

    return { isFullscreen, sync, toggle }
}
