/**
 * 应用持久化时间统一工具。
 *
 * 存储、JSON 与导出数据中的时间字段一律使用 Unix 秒级时间戳；
 * 仅在渲染层展示或需要毫秒运算的边界显式换算。
 */

/** 同秒内复用的整秒时间戳与刷新时间，避免列表/批量写入逐行调用 Date.now。 */
let cachedSecond = 0
let cachedAtMs = 0

/**
 * 当前 Unix 秒级时间戳。
 *
 * 同一秒内多次调用复用缓存值；跨秒或系统时钟回拨时刷新。
 *
 * @returns Unix 秒
 */
export function nowSeconds(): number {
    const now = Date.now()
    const currentSecond = Math.floor(now / 1000)
    if (cachedSecond === 0 || now < cachedAtMs || currentSecond !== cachedSecond) {
        cachedAtMs = now
        cachedSecond = currentSecond
    }
    return cachedSecond
}

/**
 * 清空整秒缓存，仅用于测试隔离。
 *
 * @returns 无
 */
export function resetNowSecondsCache(): void {
    cachedSecond = 0
    cachedAtMs = 0
}

/**
 * 将可能是毫秒或秒的时间戳规范为 Unix 秒。
 *
 * @param value 毫秒或秒级时间戳
 * @returns Unix 秒
 */
export function toUnixSeconds(value: number): number {
    if (!Number.isFinite(value) || value <= 0) {
        return 0
    }
    return value > 100_000_000_000 ? Math.floor(value / 1000) : Math.floor(value)
}

/**
 * 将 Unix 秒换算为毫秒，供对外兼容毫秒的展示/契约边界使用。
 *
 * @param value Unix 秒
 * @returns 毫秒
 */
export function fromUnixSeconds(value: number): number {
    return value * 1000
}
