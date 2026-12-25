/**
 * 渲染进程控制台转发。
 *
 * 把所有面向输出的 console 方法包装成「先转发给主进程、再照常输出到本地控制台」：
 * 主进程控制台与桌面日志能直接看到渲染层日志，界面本身不绘制任何 console 内容。
 * 转发是单向的、失败静默的，避免日志链路反向影响渲染流程。
 */

/** 转发到主进程的日志级别。 */
type RendererConsoleLevel = 'debug' | 'info' | 'warn' | 'error'

/** 需要转发的 console 输出方法及其对应级别。 */
const forwardedMethods: readonly {
    readonly method: string
    readonly level: RendererConsoleLevel
}[] = [
    { method: 'log', level: 'info' },
    { method: 'info', level: 'info' },
    { method: 'warn', level: 'warn' },
    { method: 'error', level: 'error' },
    { method: 'debug', level: 'debug' },
    { method: 'trace', level: 'debug' },
    { method: 'dir', level: 'info' },
    { method: 'table', level: 'info' },
]

/** 单条转发消息的最大字符数，与主进程契约的载荷上限保持余量。 */
const MAX_FORWARD_LENGTH = 16_000

/** 转发限流窗口长度（毫秒）。 */
const RATE_WINDOW_MS = 1_000

/** 各级别在每个限流窗口内最多转发的条数。 */
const LEVEL_LIMITS: Readonly<Record<RendererConsoleLevel, number>> = {
    debug: 10,
    info: 10,
    warn: 20,
    error: 50,
}

/** 单个级别的限流窗口状态。 */
interface LevelBucket {
    /** 当前窗口开始时间 */
    windowStart: number
    /** 当前窗口已转发条数 */
    sent: number
    /** 当前窗口被折叠条数 */
    dropped: number
    /** 窗口结束时的摘要定时器 */
    timer: ReturnType<typeof setTimeout> | null
}

/** 各级别的限流状态；安装时清空。 */
const buckets = new Map<RendererConsoleLevel, LevelBucket>()

/** 是否已经安装过包装，保证幂等。 */
let installed = false

/**
 * 把一个 console 参数序列化成可读文本。
 *
 * Error 优先保留完整调用栈；对象按 JSON 输出并处理循环引用；其余类型直接转字符串。
 *
 * @param value 任意 console 参数
 * @returns 可读文本
 */
function formatConsoleValue(value: unknown): string {
    if (typeof value === 'string') {
        return value
    }
    if (value instanceof Error) {
        return value.stack ?? `${value.name}: ${value.message}`
    }
    if (typeof value === 'function') {
        const name = (value as { readonly name?: string }).name ?? ''
        return `[Function ${name || 'anonymous'}]`
    }
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'undefined') {
        return String(value)
    }
    if (typeof value === 'bigint') {
        return value.toString()
    }
    if (typeof value === 'symbol') {
        return value.description ? `Symbol(${value.description})` : value.toString()
    }
    if (value === null) {
        return 'null'
    }
    try {
        const seen = new WeakSet<object>()
        const json = JSON.stringify(value, (_key, item: unknown) => {
            if (typeof item === 'bigint') {
                return item.toString()
            }
            if (typeof item === 'object' && item !== null) {
                if (seen.has(item)) {
                    return '[Circular]'
                }
                seen.add(item)
            }
            return item
        })
        return json ?? Object.prototype.toString.call(value)
    } catch {
        return Object.prototype.toString.call(value)
    }
}

/**
 * 判断渲染层日志桥接是否可用。
 *
 * @returns 可用时返回 true
 */
function bridgeAvailable(): boolean {
    try {
        if (typeof window === 'undefined') {
            return false
        }
        const app = window.picturex?.app
        return app !== undefined && typeof app.logRendererConsole === 'function'
    } catch {
        return false
    }
}

/**
 * 向主进程发送一条日志；失败静默忽略。
 *
 * @param level 输出级别
 * @param message 日志文本
 * @returns 无
 */
function sendLog(level: RendererConsoleLevel, message: string): void {
    try {
        const app = typeof window === 'undefined' ? undefined : window.picturex?.app
        if (!app || typeof app.logRendererConsole !== 'function') {
            return
        }
        app.logRendererConsole({ level, message })
    } catch {
        // 日志转发失败不能影响业务代码。
    }
}

/**
 * 取得级别的窗口状态，首次使用时初始化。
 *
 * @param level 输出级别
 * @returns 窗口状态
 */
function bucketOf(level: RendererConsoleLevel): LevelBucket {
    const existing = buckets.get(level)
    if (existing) {
        return existing
    }
    const created: LevelBucket = {
        windowStart: Date.now(),
        sent: 0,
        dropped: 0,
        timer: null,
    }
    buckets.set(level, created)
    return created
}

/**
 * 清理窗口定时器。
 *
 * @param bucket 窗口状态
 * @returns 无
 */
function clearWindowTimer(bucket: LevelBucket): void {
    if (bucket.timer !== null) {
        clearTimeout(bucket.timer)
        bucket.timer = null
    }
}

/**
 * 结束当前窗口：先补发一条折叠摘要，再重置计数。
 *
 * @param level 输出级别
 * @param bucket 窗口状态
 * @param now 当前时间
 * @returns 无
 */
function rollWindow(level: RendererConsoleLevel, bucket: LevelBucket, now: number): void {
    const dropped = bucket.dropped
    clearWindowTimer(bucket)
    bucket.windowStart = now
    bucket.sent = 0
    bucket.dropped = 0
    if (dropped > 0) {
        sendLog(
            level,
            `[console 限流] ${String(RATE_WINDOW_MS)}ms 内已折叠 ${String(dropped)} 条 ${level} 日志`,
        )
    }
}

/**
 * 安排窗口结束时的摘要补发；窗口内已有定时器时不重复注册。
 *
 * @param level 输出级别
 * @param bucket 窗口状态
 * @returns 无
 */
function scheduleWindowRollover(level: RendererConsoleLevel, bucket: LevelBucket): void {
    if (bucket.timer !== null) {
        return
    }
    const remaining = Math.max(0, bucket.windowStart + RATE_WINDOW_MS - Date.now())
    bucket.timer = setTimeout(() => {
        bucket.timer = null
        const now = Date.now()
        if (now - bucket.windowStart >= RATE_WINDOW_MS) {
            rollWindow(level, bucket, now)
            return
        }
        scheduleWindowRollover(level, bucket)
    }, remaining)
}

/**
 * 把一次 console 调用转发给主进程。
 *
 * 每个级别有独立的限流窗口：超限后只计数并在窗口结束时补发一条摘要，
 * 不再序列化参数或发起 IPC；本地原始 console 输出不受影响。
 *
 * @param level 输出级别
 * @param args console 原始参数
 * @returns 无
 */
function forward(level: RendererConsoleLevel, args: readonly unknown[]): void {
    try {
        if (!bridgeAvailable()) {
            return
        }
        const bucket = bucketOf(level)
        const now = Date.now()
        if (now - bucket.windowStart >= RATE_WINDOW_MS) {
            rollWindow(level, bucket, now)
        }
        if (bucket.sent >= LEVEL_LIMITS[level]) {
            bucket.dropped += 1
            scheduleWindowRollover(level, bucket)
            return
        }
        bucket.sent += 1
        const message = args
            .map((arg) => formatConsoleValue(arg))
            .join(' ')
            .slice(0, MAX_FORWARD_LENGTH)
        sendLog(level, message)
    } catch {
        // 日志转发失败不能影响业务代码。
    }
}

/**
 * 安装渲染进程控制台转发。
 *
 * 幂等：重复调用不会叠加包装。原始 console 方法仍会执行一次，便于本地调试。
 *
 * @returns 无
 */
export function installConsoleForwarding(): void {
    if (installed) {
        return
    }
    installed = true
    buckets.clear()
    const target = console as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const { method, level } of forwardedMethods) {
        const original = target[method]
        if (typeof original !== 'function') {
            continue
        }
        target[method] = (...args: unknown[]): unknown => {
            forward(level, args)
            return Reflect.apply(original, console, args)
        }
    }
}
