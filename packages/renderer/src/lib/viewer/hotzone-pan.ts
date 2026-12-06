/** 热区方向：-1/0/1 三态，向上为 -1。 */
export interface HotzoneDirection {
    /** 横向：-1 左，1 右 */
    readonly dx: number
    /** 纵向：-1 上，1 下 */
    readonly dy: number
}

/** 按住多久之后进入连发（毫秒）。 */
const HOLD_DELAY_MS = 500

/** 连发间隔（毫秒）。 */
const REPEAT_INTERVAL_MS = 50

/** 键名到屏幕方向的映射：W 向上、A 向左、S 向下、D 向右。 */
const KEY_DIRECTIONS: Record<string, HotzoneDirection> = {
    w: { dx: 0, dy: -1 },
    a: { dx: -1, dy: 0 },
    s: { dx: 0, dy: 1 },
    d: { dx: 1, dy: 0 },
}

/**
 * 取事件对应的热区方向。
 *
 * 按住修饰键不移动：Ctrl+W 之类属于窗口级快捷键，不能被热区截走。
 *
 * @param event 键盘事件
 * @returns 方向；不是 WSAD 时返回 null
 */
export function hotzoneDirection(event: KeyboardEvent): HotzoneDirection | null {
    if (event.metaKey || event.ctrlKey || event.altKey) {
        return null
    }
    if (event.key.length !== 1) {
        return null
    }
    return KEY_DIRECTIONS[event.key.toLowerCase()] ?? null
}

/**
 * 判断按键是否发生在可编辑控件里。
 *
 * @param event 键盘事件
 * @returns 输入框、文本域、下拉或可编辑区域内时为 true
 */
function isEditingTarget(event: KeyboardEvent): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
        return false
    }
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

/** 热区平移钩子的参数。 */
export interface HotzonePanOptions {
    /** 当前是否接收按键 */
    readonly active: () => boolean
    /** 走一步 */
    readonly onStep: (direction: HotzoneDirection) => void
    /** 被实际驱动（按下或连发） */
    readonly onActivity?: () => void
}

/** 热区平移钩子的返回。 */
export interface HotzonePan {
    /** 处理 keydown；消费时返回 true */
    readonly handleKey: (event: KeyboardEvent) => boolean
    /** 处理 keyup */
    readonly handleKeyUp: (event: KeyboardEvent) => void
    /** 清空按住状态与计时 */
    readonly stop: () => void
}

/**
 * 按住连发的方向键平移。
 *
 * 覆盖层与查看器共用同一份节奏：首帧立即走一步，按住 500ms 后每 50ms 连发，
 * 同时按住两个键时两轴一起走。窗口失焦收不到 keyup，调用方须在 blur 时调 stop。
 *
 * @param options 是否启用、走一步与活动回调
 * @returns 键盘处理与停止函数
 */
export function useHotzonePan(options: HotzonePanOptions): HotzonePan {
    const heldKeys = new Set<string>()
    let repeatTimer: ReturnType<typeof setInterval> | null = null
    let holdTimer: ReturnType<typeof setTimeout> | null = null

    /** 停止按住计时与连发。 */
    function stop(): void {
        if (holdTimer !== null) {
            clearTimeout(holdTimer)
            holdTimer = null
        }
        if (repeatTimer !== null) {
            clearInterval(repeatTimer)
            repeatTimer = null
        }
        heldKeys.clear()
    }

    /** 让全部按住的方向各走一步。 */
    function stepHeld(): void {
        for (const key of heldKeys) {
            const direction = KEY_DIRECTIONS[key]
            if (direction) {
                options.onStep(direction)
            }
        }
        if (heldKeys.size > 0) {
            options.onActivity?.()
        }
    }

    /** 处理 keydown。 */
    function handleKey(event: KeyboardEvent): boolean {
        if (event.repeat || !options.active() || isEditingTarget(event)) {
            return false
        }
        const direction = hotzoneDirection(event)
        if (!direction) {
            return false
        }
        const key = event.key.toLowerCase()
        if (heldKeys.has(key)) {
            return true
        }
        heldKeys.add(key)
        options.onStep(direction)
        options.onActivity?.()
        if (heldKeys.size === 1) {
            holdTimer = setTimeout(() => {
                holdTimer = null
                repeatTimer = setInterval(stepHeld, REPEAT_INTERVAL_MS)
            }, HOLD_DELAY_MS)
        }
        return true
    }

    /** 处理 keyup：全部松开后停止连发。 */
    function handleKeyUp(event: KeyboardEvent): void {
        const key = event.key.toLowerCase()
        if (!heldKeys.has(key)) {
            return
        }
        heldKeys.delete(key)
        if (heldKeys.size === 0) {
            stop()
        }
    }

    return { handleKey, handleKeyUp, stop }
}
