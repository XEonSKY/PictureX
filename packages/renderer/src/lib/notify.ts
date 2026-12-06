import { computed, ref } from 'vue'

/** 通知语气：错误、成功与普通信息。 */
type NotifyTone = 'error' | 'success' | 'info'

/** 一条右上角弹出通知。 */
export interface NotifyEntry {
    /** 自增 ID，同时作为列表渲染键。 */
    readonly id: number
    /** 语气，决定图标与强调色。 */
    readonly tone: NotifyTone
    /** 正文，已压成单行并截断。 */
    readonly message: string
    /** 次要说明（来源、文件位置等），为空时不渲染。 */
    readonly detail: string | null
    /** 可点的后续动作；带动作的通知不会自动消失。 */
    readonly action: NotifyAction | null
}

/** 通知上的后续动作：按钮文案与点击回调。 */
interface NotifyAction {
    /** 按钮文案 */
    readonly label: string
    /** 点击后执行；执行前通知会被移除 */
    readonly run: () => void
}

/** 通知可选参数。 */
export interface NotifyOptions {
    /** 去重键：同键通知就地替换旧内容，不新增一条。 */
    readonly key?: string
    /** 次要说明，例如错误来源与文件位置。 */
    readonly detail?: string
    /** 可点的后续动作，例如「打开相册」。 */
    readonly action?: NotifyAction
}

/** 通知自动消失时长，单位毫秒。 */
const autoDismissMs = 6000

/** 同时可见的通知数量上限。 */
const maxVisible = 4

/** 正文最大长度，超出部分以省略号截断。 */
const maxMessageLength = 160

/** 次要说明最大长度，超出部分以省略号截断。 */
const maxDetailLength = 240

/** 当前可见通知，按从旧到新排列。 */
const entries = ref<NotifyEntry[]>([])

/** 对外暴露的只读通知列表，界面据此渲染。 */
export const notifications = computed<readonly NotifyEntry[]>(() => entries.value)

/** 自增 ID 计数器。 */
let nextId = 1

/** 每条通知的自动消失定时器。 */
const timers = new Map<number, number>()

/** 去重键到通知 ID 的映射。 */
const keyToId = new Map<string, number>()

/**
 * 把任意文本压成单行并截断到指定长度。
 *
 * @param text 原始文本
 * @param max 最大字符数
 * @returns 单行且不超过上限的文本
 */
function truncateNotifyText(text: string, max: number): string {
    const single = text.replace(/\s+/g, ' ').trim()
    if (single.length <= max) {
        return single
    }
    return `${single.slice(0, max - 1)}…`
}

/**
 * 清除某条通知的自动消失定时器。
 *
 * @param id 通知 ID
 * @returns 无
 */
function clearTimer(id: number): void {
    const timer = timers.get(id)
    if (timer !== undefined) {
        window.clearTimeout(timer)
        timers.delete(id)
    }
}

/**
 * 为某条通知重新开始自动消失计时。
 *
 * @param id 通知 ID
 * @param tone 通知语气
 * @param sticky 是否常驻：带后续动作的通知等用户处理，不自动消失
 * @returns 无
 */
function scheduleDismiss(id: number, tone: NotifyTone, sticky = false): void {
    clearTimer(id)
    if (sticky || tone === 'error') {
        // 错误必须由用户确认：导入失败、磁盘写满等提示不能在用户看到前消失。
        return
    }
    timers.set(
        id,
        window.setTimeout(() => {
            dismissNotify(id)
        }, autoDismissMs),
    )
}

/**
 * 移除一条通知。
 *
 * @param id 通知 ID
 * @returns 无
 */
export function dismissNotify(id: number): void {
    clearTimer(id)
    for (const [key, value] of keyToId) {
        if (value === id) {
            keyToId.delete(key)
        }
    }
    entries.value = entries.value.filter((entry) => entry.id !== id)
}

/**
 * 清空全部通知。
 *
 * @returns 无
 */
export function clearNotifications(): void {
    for (const id of timers.keys()) {
        window.clearTimeout(id)
    }
    timers.clear()
    keyToId.clear()
    entries.value = []
}

/**
 * 推入一条通知。
 *
 * 同键通知就地替换并重新计时；超出上限时先挤掉最旧的一条。
 *
 * @param tone 语气
 * @param message 正文
 * @param options 可选参数：去重键与次要说明
 * @returns 通知 ID
 */
function push(tone: NotifyTone, message: string, options: NotifyOptions = {}): number {
    const text = truncateNotifyText(message, maxMessageLength)
    const detail = options.detail ? truncateNotifyText(options.detail, maxDetailLength) : null
    const key = options.key
    const action = options.action ?? null
    if (key) {
        const existing = keyToId.get(key)
        if (existing !== undefined) {
            entries.value = entries.value.map((entry) =>
                entry.id === existing ? { ...entry, tone, message: text, detail, action } : entry,
            )
            scheduleDismiss(existing, tone, action !== null)
            return existing
        }
    }
    const entry: NotifyEntry = { id: nextId++, tone, message: text, detail, action }
    const next = [...entries.value, entry]
    while (next.length > maxVisible) {
        const dropped = next.shift()
        if (dropped) {
            clearTimer(dropped.id)
            for (const [name, value] of keyToId) {
                if (value === dropped.id) {
                    keyToId.delete(name)
                }
            }
        }
    }
    entries.value = next
    if (key) {
        keyToId.set(key, entry.id)
    }
    scheduleDismiss(entry.id, tone, action !== null)
    return entry.id
}

/**
 * 右上角弹出错误通知。
 *
 * @param message 错误正文，过长会被截断
 * @param options 可选参数：去重键与次要说明
 * @returns 通知 ID
 */
export function notifyError(message: string, options: NotifyOptions = {}): number {
    return push('error', message, options)
}

/**
 * 右上角弹出成功通知。
 *
 * @param message 正文，过长会被截断
 * @param options 可选参数：去重键与次要说明
 * @returns 通知 ID
 */
export function notifySuccess(message: string, options: NotifyOptions = {}): number {
    return push('success', message, options)
}

/**
 * 右上角弹出普通信息通知。
 *
 * @param message 正文，过长会被截断
 * @param options 可选参数：去重键与次要说明
 * @returns 通知 ID
 */
export function notifyInfo(message: string, options: NotifyOptions = {}): number {
    return push('info', message, options)
}
