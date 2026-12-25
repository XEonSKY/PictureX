import type { ShellView } from './navigation'
import { defineStore } from './store'

/**
 * 应用内导航历史。
 *
 * 桌面端没有浏览器地址栏，但用户的鼠标侧键与 Alt+←/→ 习惯仍然存在；
 * 这里维护一份视图级历史栈，并允许页面注册「返回拦截」——
 * 例如相册详情打开时，第一次返回先回到相册列表，而不是直接跳到上一个视图。
 */

/** 一条历史记录。 */
interface HistoryStop {
    /** 视图键 */
    readonly view: ShellView
}

/** 导航历史 store：栈、位置与页面级拦截器。 */
const historyStore = defineStore(
    'navigation.history',
    () => ({
        /** 历史栈，index 指向当前停留的一条。 */
        stops: [] as HistoryStop[],
        /** 当前在栈中的位置；-1 表示尚未初始化。 */
        index: -1,
    }),
    {
        reset: (state) => {
            state.stops.length = 0
            state.index = -1
            applyStop = null
            interceptor = null
            forwardInterceptor = null
            replaying = false
        },
    },
)
const { stops } = historyStore

/** 应用某个历史记录（由 App 注入，切换视图但不写历史）。 */
let applyStop: ((view: ShellView) => void) | null = null

/** 页面级返回拦截；返回 true 表示已消费这次返回。 */
let interceptor: (() => boolean) | null = null

/** 页面级前进拦截；返回 true 表示已消费这次前进。 */
let forwardInterceptor: (() => boolean) | null = null

/** 正在按历史回放，避免再次写入历史。 */
let replaying = false

/**
 * 注入历史应用函数。
 *
 * @param apply 切换到指定视图（不写历史）
 * @returns 无
 */
export function configureHistory(apply: (view: ShellView) => void): void {
    applyStop = apply
}

/**
 * 注册返回拦截。
 *
 * 只允许一个拦截者：当前活动的页面在挂载/激活时注册，卸载/失活时注销。
 *
 * @param handler 返回 true 表示这次返回已被页面消费
 * @returns 注销函数
 */
export function registerHistoryInterceptor(handler: () => boolean): () => void {
    interceptor = handler
    return () => {
        if (interceptor === handler) {
            interceptor = null
        }
    }
}

/**
 * 注册页面级前进拦截。
 *
 * 与返回拦截配对使用：页面内部维护前进栈时，鼠标侧键 / Alt+→ 先交给页面处理。
 *
 * @param handler 返回 true 表示这次前进已被页面消费
 * @returns 注销函数
 */
export function registerHistoryForwardInterceptor(handler: () => boolean): () => void {
    forwardInterceptor = handler
    return () => {
        if (forwardInterceptor === handler) {
            forwardInterceptor = null
        }
    }
}

/**
 * 初始化历史栈（只在启动时调用一次）。
 *
 * @param view 初始视图
 * @returns 无
 */
export function initHistory(view: ShellView): void {
    stops.length = 0
    stops.push({ view })
    historyStore.index = 0
}

/**
 * 记录一次视图切换。
 *
 * 从历史中间跳转时会截断前进分支，和浏览器的行为一致。
 *
 * @param view 目标视图
 * @returns 无
 */
export function pushHistory(view: ShellView): void {
    if (replaying) {
        return
    }
    const current = stops[historyStore.index]
    if (current?.view === view) {
        return
    }
    stops.splice(historyStore.index + 1)
    stops.push({ view })
    historyStore.index = stops.length - 1
}

/**
 * 是否可以后退。
 *
 * @returns 栈内有更早的记录时为 true
 */
export function canGoBack(): boolean {
    return historyStore.index > 0 || interceptor !== null
}

/**
 * 是否可以前进。
 *
 * @returns 栈内有更晚的记录时为 true
 */
export function canGoForward(): boolean {
    return (
        forwardInterceptor !== null ||
        (historyStore.index >= 0 && historyStore.index < stops.length - 1)
    )
}

/**
 * 后退一步。
 *
 * 先让当前页面处理（例如关闭相册详情），没人消费时再回放到上一个视图。
 *
 * @returns 是否发生了跳转
 */
export function goBack(): boolean {
    if (interceptor !== null && interceptor()) {
        return true
    }
    if (historyStore.index <= 0 || applyStop === null) {
        return false
    }
    historyStore.index -= 1
    const stop = stops[historyStore.index]
    if (!stop) {
        return false
    }
    replaying = true
    try {
        applyStop(stop.view)
    } finally {
        replaying = false
    }
    return true
}

/**
 * 前进一步。
 *
 * @returns 是否发生了跳转
 */
export function goForward(): boolean {
    if (forwardInterceptor !== null && forwardInterceptor()) {
        return true
    }
    if (historyStore.index < 0 || historyStore.index >= stops.length - 1 || applyStop === null) {
        return false
    }
    historyStore.index += 1
    const stop = stops[historyStore.index]
    if (!stop) {
        return false
    }
    replaying = true
    try {
        applyStop(stop.view)
    } finally {
        replaying = false
    }
    return true
}

/**
 * 安装鼠标侧键与 Alt+方向键的后退/前进。
 *
 * Electron 渲染层收不到浏览器的原生前进后退，必须在应用内自己实现；
 * 侧键在 Chromium 里以 mouseup 的 button 3（后退）/ 4（前进）上报。
 *
 * @returns 卸载函数
 */
export function installHistoryNavigation(): () => void {
    /**
     * 鼠标侧键：3 后退、4 前进。
     *
     * @param event 鼠标事件
     * @returns 无
     */
    function onMouseUp(event: MouseEvent): void {
        if (event.button !== 3 && event.button !== 4) {
            return
        }
        event.preventDefault()
        event.stopPropagation()
        if (event.button === 3) {
            goBack()
        } else {
            goForward()
        }
    }

    /**
     * 键盘：Alt+← 后退、Alt+→ 前进。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeyDown(event: KeyboardEvent): void {
        if (!event.altKey || event.ctrlKey || event.metaKey) {
            return
        }
        if (event.key === 'ArrowLeft') {
            if (goBack()) {
                event.preventDefault()
            }
        } else if (event.key === 'ArrowRight') {
            if (goForward()) {
                event.preventDefault()
            }
        }
    }

    window.addEventListener('mouseup', onMouseUp, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
        window.removeEventListener('mouseup', onMouseUp, true)
        window.removeEventListener('keydown', onKeyDown, true)
    }
}
