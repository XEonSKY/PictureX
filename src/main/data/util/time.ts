/**
 * 应用持久化时间统一工具。
 *
 * 存储、JSON 与导出数据中的时间字段一律使用 Unix 秒级时间戳；
 * 仅在渲染层展示或需要毫秒运算的边界显式换算。
 */

/**
 * 当前 Unix 秒级时间戳。
 *
 * @returns Unix 秒
 */
export function nowSeconds(): number {
    return Math.floor(Date.now() / 1000)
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
