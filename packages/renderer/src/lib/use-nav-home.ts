import { nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted } from 'vue'
import { APP_EVENTS, appEventDetail } from './app-events'
import type { ShellView } from './navigation'

/** 支持纵向滚动位置读写的容器。 */
export interface ScrollResetTarget {
    /** 当前纵向滚动位置 */
    scrollTop: number
}

/** 滚动复位默认最多等待的帧数：覆盖相册列表切换等延迟挂载的容器。 */
const defaultFrames = 24

/** 找到容器后继续复位并观察的帧数：覆盖下一帧才写回的滚动记忆。 */
const settleFrames = 3

/**
 * 安排一次下一帧回调；没有 requestAnimationFrame 的环境（测试）退回定时器。
 *
 * @param task 回调
 * @returns 无
 */
function scheduleNextFrame(task: () => void): void {
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(task)
        return
    }
    setTimeout(task, 16)
}

/**
 * 等 DOM 更新后把滚动容器移回顶部。
 *
 * 子视图切换时容器可能整块重建：这里先等一次 nextTick，再按帧重试，
 * 直到容器出现并完成复位，避免拿到空容器或旧节点。
 *
 * @param target 返回当前滚动容器；容器尚未渲染时返回 null
 * @param frames 最多等待的帧数
 * @returns 复位完成或等待超时后 resolve
 */
export function resetScrollTop(
    target: () => ScrollResetTarget | null,
    frames = defaultFrames,
): Promise<void> {
    return nextTick().then(
        () =>
            new Promise<void>((resolve) => {
                let remaining = Math.max(0, frames)
                const attempt = (): void => {
                    const node = target()
                    if (node) {
                        node.scrollTop = 0
                        if (node.scrollTop === 0 || remaining <= 0) {
                            resolve()
                            return
                        }
                    }
                    if (remaining <= 0) {
                        resolve()
                        return
                    }
                    remaining -= 1
                    scheduleNextFrame(attempt)
                }
                attempt()
            }),
    )
}

/**
 * 把一棵页面子树里的所有纵向滚动位置清零。
 *
 * 插件页面由插件自己渲染滚动容器，主壳拿不到具体 ref，
 * 只能按 DOM 兜底；同时清掉子级列表、侧栏与虚拟列表的滚动位置。
 *
 * @param root 页面根节点
 * @returns 无
 */
function resetScrollTree(root: ParentNode): void {
    if (root instanceof Element && root.scrollTop !== 0) {
        root.scrollTop = 0
    }
    for (const node of root.querySelectorAll<HTMLElement>('*')) {
        if (node.scrollTop !== 0) {
            node.scrollTop = 0
        }
    }
}

/**
 * 等 DOM 更新后把指定页面子树滚回顶部。
 *
 * 与 {@link resetScrollTop} 的差别是这里按页面根节点批量处理，
 * 供主壳在侧栏导航后统一兜底插件页面；找到根节点后再多观察几帧，
 * 避免滚动记忆在下一帧把位置写回来。
 *
 * @param root 返回目标页面根节点；页面尚未挂载时返回 null
 * @param frames 最多等待的帧数
 * @returns 复位完成或等待超时后 resolve
 */
export function resetPageScroll(
    root: () => ParentNode | null,
    frames = defaultFrames,
): Promise<void> {
    return nextTick().then(
        () =>
            new Promise<void>((resolve) => {
                let remaining = Math.max(0, frames)
                let settled = 0
                const attempt = (): void => {
                    const node = root()
                    if (node) {
                        resetScrollTree(node)
                        settled += 1
                        if (settled >= settleFrames || remaining <= 0) {
                            resolve()
                            return
                        }
                    } else {
                        settled = 0
                    }
                    if (remaining <= 0) {
                        resolve()
                        return
                    }
                    remaining -= 1
                    scheduleNextFrame(attempt)
                }
                attempt()
            }),
    )
}

/** 侧栏回到首页信号的参数。 */
export interface UseNavHomeOptions {
    /** 需要响应的视图键 */
    view: ShellView
    /** 回到该页首页时的状态复位动作；滚动复位可在其中调用 {@link resetScrollTop} */
    reset: () => void | Promise<void>
}

/**
 * 订阅侧栏「回到页面首页」信号。
 *
 * 页面被 KeepAlive 缓存后不会卸载：失活时解绑，激活时重新绑定，
 * 避免隐藏页继续响应导航；同一视图的幂等重置由调用方在 reset 里完成。
 *
 * @param options 视图键与复位动作
 * @returns 无
 */
export function useNavHome(options: UseNavHomeOptions): void {
    /**
     * 收到信号时执行本页的复位动作。
     *
     * @param event 应用级导航事件
     * @returns 无
     */
    function onNavHome(event: Event): void {
        if (appEventDetail(event) !== options.view) {
            return
        }
        void Promise.resolve(options.reset()).catch((error: unknown) => {
            console.error('[nav-home] reset failed', error)
        })
    }

    /**
     * 绑定窗口事件。
     *
     * @returns 无
     */
    function bind(): void {
        window.addEventListener(APP_EVENTS.navHome, onNavHome)
    }

    /**
     * 解绑窗口事件。
     *
     * @returns 无
     */
    function unbind(): void {
        window.removeEventListener(APP_EVENTS.navHome, onNavHome)
    }

    onMounted(bind)
    onActivated(bind)
    onDeactivated(unbind)
    onBeforeUnmount(unbind)
}
