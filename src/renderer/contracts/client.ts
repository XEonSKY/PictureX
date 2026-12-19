import type { RouteSchema } from './router'

/** 查询参数值：数组会按逗号连接，undefined / 空串会被丢弃。 */
export type QueryValue = string | number | boolean | readonly (string | number)[] | undefined

/**
 * 用路由定义生成路径，并统一编码参数。
 *
 * @param route 路由定义
 * @param params 路径参数
 * @returns 带前导斜杠的路径
 * @throws {Error} 缺少路径参数时抛出
 */
export function buildPath(
    route: Pick<RouteSchema, 'path'>,
    params: Readonly<Record<string, string | number>> = {},
): string {
    return route.path.replace(/:([A-Za-z0-9_]+)/g, (_match, name: string) => {
        const value = params[name]
        if (value === undefined || value === null || value === '') {
            throw new Error(`缺少路由参数：${name}`)
        }
        return encodeURIComponent(String(value))
    })
}

/**
 * 把查询对象收敛成字符串表：空值丢弃、数组按逗号连接。
 *
 * IPC 信封把 query 作为独立字段传递，这里保留结构而不是拼进路径。
 *
 * @param query 查询参数
 * @returns 只含有效参数的字符串表
 */
export function buildQueryObject(
    query: Readonly<Record<string, QueryValue>> = {},
): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === '') {
            continue
        }
        if (Array.isArray(value)) {
            if (value.length === 0) {
                continue
            }
            result[key] = value.join(',')
            continue
        }
        result[key] = String(value)
    }
    return result
}

/**
 * 把查询对象序列化为查询串；空值直接跳过，数组按逗号连接。
 *
 * @param query 查询参数
 * @returns 以 ? 开头的查询串；没有有效参数时为空串
 */
export function buildQuery(query: Readonly<Record<string, QueryValue>> = {}): string {
    const entries = Object.entries(buildQueryObject(query))
    return entries.length > 0
        ? `?${entries
              .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
              .join('&')}`
        : ''
}
