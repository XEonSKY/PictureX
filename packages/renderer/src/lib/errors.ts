/** 渲染层异常的来源。 */
export type RuntimeErrorSource = 'window' | 'unhandledrejection' | 'vue'

/** 一条渲染层异常记录。 */
export interface RuntimeErrorRecord {
    /** 发生时间戳（毫秒）。 */
    readonly at: number
    /** 异常来源。 */
    readonly source: RuntimeErrorSource
    /** 异常消息。 */
    readonly message: string
    /** 异常调用栈；非 Error 对象时为 null。 */
    readonly stack: string | null
    /** 来源附加信息：Vue 的 error info，或 window 错误的文件位置。 */
    readonly info: string | null
}

/** 运行时报错事件名，界面订阅后弹出提示。 */
export const RUNTIME_ERROR_EVENT = 'px:runtime-error'

/** 环形缓冲容量上限。 */
const maxRecords = 20

/** 同一条消息的去重窗口，单位毫秒。 */
const dedupeWindow = 2000

/** 最近异常记录，按发生顺序追加，超出容量时丢弃最旧一条。 */
const records: RuntimeErrorRecord[] = []

/** 消息到最近一次上报时间的映射，用于节流去重。 */
const lastReportedAt = new Map<string, number>()

/** 是否已安装全局监听，保证重复调用只安装一次。 */
let installed = false

/** 通知正文的最大长度，超出部分以省略号截断。 */
const maxNoticeMessage = 180

/** 通知描述的最大长度，超出部分以省略号截断。 */
const maxNoticeDetail = 240

/**
 * 已知的浏览器噪音消息。
 *
 * 这些不是业务异常：ResizeObserver 循环告警来自布局自测量，重复注册的 Vue watcher
 * 由组件库内部产生，Sonner 在 HMR 下的前导锁定提示也没有用户可操作项。
 * 它们照常写进控制台与错误记录，但不弹通知，避免盖住界面。
 */
const quietMessages: readonly RegExp[] = [
    /ResizeObserver loop/i,
    /Duplicate app instance/i,
    /multiple Vue apps/i,
    /only be called once per app/i,
    /sonner/i,
]

/**
 * 判断异常是否属于可以静默的浏览器噪音。
 *
 * @param message 异常消息
 * @returns 命中噪音列表时返回 true
 */
export function isQuietRuntimeMessage(message: string): boolean {
    return quietMessages.some((pattern) => pattern.test(message))
}

/**
 * 把文本压成单行并截断。
 *
 * @param text 原始文本
 * @param max 最大字符数
 * @returns 单行且不超过上限的文本
 */
function clampText(text: string, max: number): string {
    const single = text.replace(/\s+/g, ' ').trim()
    if (single.length <= max) {
        return single
    }
    return `${single.slice(0, max - 1)}…`
}

/**
 * 压缩文件位置：只保留末尾两级路径与行列号。
 *
 * @param location 形如 `app://renderer/assets/x.js:12:34` 的位置串
 * @returns 压缩后的位置，无法识别时原样返回
 */
function compactLocation(location: string): string {
    const parts = location.trim().split(':')
    let suffix = ''
    const column = parts[parts.length - 1] ?? ''
    const line = parts[parts.length - 2] ?? ''
    if (parts.length >= 3 && /^\d+$/.test(column) && /^\d+$/.test(line)) {
        suffix = `:${line}:${column}`
        parts.splice(-2)
    }
    const file = parts.join(':')
    const segments = file.split(/[\\/]/).filter((segment) => segment.length > 0)
    if (segments.length === 0) {
        return location.trim()
    }
    return `${segments.slice(-2).join('/')}${suffix}`
}

/**
 * 把一条异常记录压成通知文案。
 *
 * 正文只保留单行消息并截断；描述由来源标签与压缩后的文件位置拼成，
 * Vue 错误的 info 与 window 错误的文件名行列号都能直接读。
 *
 * @param record 异常记录
 * @param sourceLabels 来源到本地化标签的映射
 * @returns 通知正文与描述，没有附加信息时描述只有来源标签
 */
export function describeRuntimeError(
    record: RuntimeErrorRecord,
    sourceLabels: Record<RuntimeErrorSource, string>,
): { message: string; detail: string } {
    const source = sourceLabels[record.source]
    const info = record.info ? compactLocation(record.info) : ''
    return {
        message: clampText(record.message, maxNoticeMessage),
        detail: clampText(info ? `${source} · ${info}` : source, maxNoticeDetail),
    }
}

/**
 * 提取异常消息文本。
 *
 * @param error 任意异常值
 * @returns Error 取其 message，其余统一转成字符串
 */
function messageOf(error: unknown): string {
    if (error instanceof Error) {
        return error.message
    }
    return String(error)
}

/**
 * 提取异常调用栈。
 *
 * @param error 任意异常值
 * @returns Error 的调用栈，缺失或非 Error 时为 null
 */
function stackOf(error: unknown): string | null {
    if (error instanceof Error) {
        return error.stack ?? null
    }
    return null
}

/**
 * 清理去重表中已过窗口期的条目，避免长期运行时表无限增长。
 *
 * @param now 当前时间戳
 * @returns 无
 */
function pruneReportedAt(now: number): void {
    for (const [message, at] of lastReportedAt) {
        if (now - at >= dedupeWindow) {
            lastReportedAt.delete(message)
        }
    }
}

/**
 * 记录一条渲染层异常，并广播给界面。
 *
 * 同一消息在去重窗口内重复出现时只记录一次，避免动画或渲染循环反复刷屏。
 * 记录成功后向 window 派发 {@link RUNTIME_ERROR_EVENT} 事件，界面据此提示用户。
 *
 * @param error 异常值，可以是 Error、字符串或任意对象
 * @param context 可选上下文：来源与附加信息
 * @returns 无
 */
export function reportError(
    error: unknown,
    context: { source?: RuntimeErrorSource; info?: string } = {},
): void {
    try {
        const message = messageOf(error)
        const now = Date.now()
        const previous = lastReportedAt.get(message)
        if (previous !== undefined && now - previous < dedupeWindow) {
            return
        }
        lastReportedAt.set(message, now)
        if (lastReportedAt.size > maxRecords * 2) {
            pruneReportedAt(now)
        }
        const record: RuntimeErrorRecord = {
            at: now,
            source: context.source ?? 'window',
            message,
            stack: stackOf(error),
            info: context.info ?? null,
        }
        records.push(record)
        if (records.length > maxRecords) {
            records.shift()
        }
        console.error('[renderer]', message, record.stack)
        // 浏览器噪音只留日志，不弹通知：界面上没有用户可做的动作。
        if (!isQuietRuntimeMessage(message)) {
            window.dispatchEvent(
                new CustomEvent<RuntimeErrorRecord>(RUNTIME_ERROR_EVENT, { detail: record }),
            )
        }
    } catch {
        // 上报链路自身出错时保持静默，避免再次触发全局错误处理
    }
}

/**
 * 处理 window 的 error 事件。
 *
 * @param event 错误事件
 * @returns 无
 */
function onWindowError(event: ErrorEvent): void {
    try {
        const location = event.filename
            ? `${event.filename}:${event.lineno}:${event.colno}`
            : undefined
        const error: unknown = event.error ?? event.message
        reportError(error, { source: 'window', info: location })
    } catch {
        // 监听器内不再抛出异常
    }
}

/**
 * 处理未捕获的 Promise rejection。
 *
 * @param event rejection 事件
 * @returns 无
 */
function onUnhandledRejection(event: PromiseRejectionEvent): void {
    try {
        // 保守提取：字符串原样使用，Error 取 message，其余转成字符串
        const reason: unknown = event.reason
        reportError(reason, { source: 'unhandledrejection' })
    } catch {
        // 监听器内不再抛出异常
    }
}

/**
 * 安装全局异常兜底。
 *
 * 幂等：重复调用只会安装一次监听。
 *
 * @returns 无
 */
export function installRuntimeErrorReporting(): void {
    if (installed) {
        return
    }
    installed = true
    try {
        window.addEventListener('error', onWindowError)
        window.addEventListener('unhandledrejection', onUnhandledRejection)
    } catch {
        // 环境不支持时放弃安装，不影响应用启动
    }
}
