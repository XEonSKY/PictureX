/**
 * 前端轻提示：只通过 antdv-next 的 message 弹出简短提示。
 *
 * 不再自绘通知卡片。组件层（PxAppProvider 内的桥）把 antdv-next 的 message
 * 实例注册进来，提示才能继承 ConfigProvider 主题；实例就绪前的少量提示先排队，
 * 就绪后按顺序补发。
 */

/** 提示语气：错误、成功与普通信息。 */
type NotifyTone = 'error' | 'success' | 'info'

/** 通知上的后续动作：点击提示时执行。 */
interface NotifyAction {
    /** 按钮文案（不再绘制，仅保留调用方结构） */
    readonly label: string
    /** 点击后执行 */
    readonly run: () => void
}

/** 通知可选参数。 */
export interface NotifyOptions {
    /** 去重键：同键提示就地替换旧内容，不新增一条。 */
    readonly key?: string
    /** 次要说明（仅保留兼容，简短提示只展示正文） */
    readonly detail?: string
    /** 可点的后续动作，例如「打开相册」；点击提示时触发。 */
    readonly action?: NotifyAction
}

/** antdv-next message 实例的最小结构。 */
interface NotifyMessageApi {
    /** 打开一条提示 */
    open(config: {
        readonly key?: string | number
        readonly type?: NotifyTone | 'warning' | 'loading'
        readonly content: string
        readonly duration?: number
        readonly onClick?: () => void
        readonly onClose?: () => void
    }): unknown
    /** 按 key 销毁提示 */
    destroy(key?: string | number): void
}

/** 正文最大长度，超出部分以省略号截断；保证提示足够简短。 */
const maxMessageLength = 160

/** 等待 message 实例就绪的提示队列上限。 */
const maxPending = 20

/** 已注册的 antdv-next message 实例；未挂载时为 null。 */
let messageApi: NotifyMessageApi | null = null

/** 等待实例就绪的提示，按产生顺序补发。 */
const pending: (() => void)[] = []

/** 自增 ID 计数器，作为函数返回值保持原有调用签名。 */
let nextId = 1

/** 已展示通知的 ID 到 message key 映射；自动关闭时随 onClose 清理，不会无限增长。 */
const idToKey = new Map<number, string>()

/**
 * 把任意文本压成单行并截断。
 *
 * @param text 原始文本
 * @returns 单行且不超过上限的文本
 */
function compactMessage(text: string): string {
    const single = text.replace(/\s+/g, ' ').trim()
    if (single.length <= maxMessageLength) {
        return single
    }
    return `${single.slice(0, maxMessageLength - 1)}…`
}

/**
 * 注册 antdv-next message 实例。
 *
 * 由 PxAppProvider 内的桥组件在挂载时调用；卸载时传 null 断开。
 *
 * @param api message 实例；null 表示断开
 * @returns 无
 */
export function setNotifyMessageApi(api: NotifyMessageApi | null): void {
    messageApi = api
    if (api === null) {
        return
    }
    for (const task of pending.splice(0)) {
        task()
    }
}

/**
 * 立即或排队执行一条提示。
 *
 * @param run 打开提示的动作
 * @returns 无
 */
function schedule(run: () => void): void {
    if (messageApi !== null) {
        run()
        return
    }
    // 实例就绪前先排队；超出上限时丢弃最旧一条，避免启动异常刷满队列。
    if (pending.length >= maxPending) {
        pending.shift()
    }
    pending.push(run)
}

/**
 * 推入一条短提示。
 *
 * 同键提示由 antdv-next message 就地更新；正文字数超限会压缩为单行并截断。
 *
 * @param tone 语气
 * @param message 正文
 * @param options 可选参数：去重键与点击动作
 * @returns 通知 ID
 */
function push(tone: NotifyTone, message: string, options: NotifyOptions = {}): number {
    const id = nextId++
    const key = options.key ?? `px-notify-${String(id)}`
    const content = compactMessage(message)
    const action = options.action
    schedule(() => {
        const api = messageApi
        if (api === null) {
            return
        }
        idToKey.set(id, key)
        api.open({
            key,
            type: tone,
            content,
            duration: tone === 'error' ? 6 : 3,
            onClose: () => {
                if (idToKey.get(id) === key) {
                    idToKey.delete(id)
                }
            },
            ...(action
                ? {
                      onClick: () => {
                          dismissNotify(id)
                          action.run()
                      },
                  }
                : {}),
        })
    })
    return id
}

/**
 * 移除一条提示。
 *
 * @param id 通知 ID
 * @returns 无
 */
export function dismissNotify(id: number): void {
    const key = idToKey.get(id)
    if (key === undefined) {
        return
    }
    idToKey.delete(id)
    messageApi?.destroy(key)
}

/**
 * 关闭当前全部提示。
 *
 * @returns 无
 */
export function clearNotifications(): void {
    pending.length = 0
    for (const key of idToKey.values()) {
        messageApi?.destroy(key)
    }
    idToKey.clear()
}

/**
 * 弹出错误短提示。
 *
 * @param message 错误正文，过长会被截断
 * @param options 可选参数：去重键与点击动作
 * @returns 通知 ID
 */
export function notifyError(message: string, options: NotifyOptions = {}): number {
    return push('error', message, options)
}

/**
 * 弹出成功短提示。
 *
 * @param message 正文，过长会被截断
 * @param options 可选参数：去重键与点击动作
 * @returns 通知 ID
 */
export function notifySuccess(message: string, options: NotifyOptions = {}): number {
    return push('success', message, options)
}

/**
 * 弹出普通信息短提示。
 *
 * @param message 正文，过长会被截断
 * @param options 可选参数：去重键与点击动作
 * @returns 通知 ID
 */
export function notifyInfo(message: string, options: NotifyOptions = {}): number {
    return push('info', message, options)
}
