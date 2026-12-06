/** 失败日志限流器。 */
export interface FailureThrottle {
    /**
     * 判断本次失败是否应写入日志。
     *
     * 同一键在窗口期内只有第一次返回 true；窗口过期后重新放行。
     *
     * @param key 限流键，通常是上游主机名
     * @param now 当前时间戳，默认取系统时间
     * @returns 是否写入日志
     */
    shouldLog: (key: string, now?: number) => boolean
}

/** 限流表最大条目数，超过时清理过期项，避免长时间运行后无限增长。 */
const MAX_ENTRIES = 256

/**
 * 创建按时间窗口去重的失败日志限流器。
 *
 * 用于同一上游地址连续失败时只记一条 WARN，避免一次打开图库刷出上百条错误日志。
 *
 * @param windowMs 去重窗口毫秒数，默认 60 秒
 * @returns 限流器
 */
export function createFailureThrottle(windowMs = 60_000): FailureThrottle {
    const lastSeen = new Map<string, number>()
    return {
        shouldLog: (key, now = Date.now()) => {
            const previous = lastSeen.get(key)
            if (previous !== undefined && now - previous < windowMs) {
                return false
            }
            if (lastSeen.size >= MAX_ENTRIES) {
                for (const [entry, timestamp] of lastSeen) {
                    if (now - timestamp >= windowMs) {
                        lastSeen.delete(entry)
                    }
                }
            }
            lastSeen.set(key, now)
            return true
        },
    }
}
