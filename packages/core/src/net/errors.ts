/** cause 链上可能出现的字段。 */
interface CauseLike {
    /** 系统错误码，例如 ENOTFOUND */
    readonly code?: unknown
    /** 系统调用名，例如 getaddrinfo */
    readonly syscall?: unknown
    /** 目标主机名 */
    readonly hostname?: unknown
    /** 目标主机（部分实现使用 host） */
    readonly host?: unknown
    /** 错误说明 */
    readonly message?: unknown
    /** 下一层原因 */
    readonly cause?: unknown
}

/**
 * 把未知值转成 cause 形状。
 *
 * @param value 未知值
 * @returns cause 形状；非对象时返回 null
 */
function asCause(value: unknown): CauseLike | null {
    if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
        return value as CauseLike
    }
    return null
}

/**
 * 读取非空字符串字段。
 *
 * @param value 字段值
 * @returns 去空白后的字符串；无效时返回 undefined
 */
function readText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined
    }
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

/**
 * 读取错误自身的说明文本。
 *
 * @param error 未知错误
 * @returns 说明文本；无法读取时返回 undefined
 */
function readMessage(error: unknown): string | undefined {
    if (typeof error === 'string') {
        return readText(error)
    }
    return readText(asCause(error)?.message)
}

/**
 * 把一个 fetch 异常压成一行人类可读的原因，例如 "ENOTFOUND hf-mirror.com（getaddrinfo）"。
 *
 * 沿 `cause` 链查找第一层带 `code`、`syscall` 或主机名的错误，拼成
 * `${code} ${host}（${syscall}）`；缺失的部分自动省略。整条链都拿不到结构化字段时
 * 退回错误自身的 `message`，避免再出现只有 "fetch failed" 的日志。
 *
 * @param error 捕获到的异常，可以是 Error、字符串或任意值
 * @returns 单行原因说明，永不为空
 */
export function describeFetchError(error: unknown): string {
    const fallback = readMessage(error) ?? '未知网络错误'
    const seen = new Set<unknown>()
    let current: unknown = error
    while (current !== undefined && current !== null && !seen.has(current)) {
        seen.add(current)
        const record = asCause(current)
        if (!record) {
            break
        }
        const code = readText(record.code)
        const syscall = readText(record.syscall)
        const host = readText(record.hostname) ?? readText(record.host)
        if (code !== undefined || host !== undefined || syscall !== undefined) {
            const head = [code, host].filter((part): part is string => part !== undefined).join(' ')
            const label = head.length > 0 ? head : '网络错误'
            return syscall === undefined ? label : `${label}（${syscall}）`
        }
        current = record.cause
    }
    return fallback
}

/**
 * 判断一个下载异常是否属于网络类故障。
 *
 * 命中以下任一条件即视为网络类：消息是 `fetch failed`、`cause` 链上出现系统错误码、
 * 或消息里带常见网络错误关键字。HTTP 状态错误、校验失败与取消都不算网络类。
 *
 * @param error 捕获到的异常
 * @returns 是否属于网络类故障
 */
export function isNetworkFetchError(error: unknown): boolean {
    const message = readMessage(error) ?? ''
    if (/fetch failed|socket hang up|network error|请求超时/i.test(message)) {
        return true
    }
    const seen = new Set<unknown>()
    let current: unknown = error
    while (current !== undefined && current !== null && !seen.has(current)) {
        seen.add(current)
        const record = asCause(current)
        if (!record) {
            break
        }
        if (readText(record.code) !== undefined) {
            return true
        }
        current = record.cause
    }
    return false
}
