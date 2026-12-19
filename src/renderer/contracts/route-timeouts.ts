/**
 * 长耗时路由表与超时语义解析。
 *
 * 独立成无依赖模块：preload 只需要按方法与路径判断「短超时还是长超时」，
 * 不需要整张带 Zod 校验器的路由表（那会把 zod 拖进 preload bundle）。
 * `shared/routes.ts` 用 `defineTimedRoute` 声明带 `timeout: 'long'` 的路由，
 * 并在声明期断言每条长路由都登记在这里，防止两份清单漂移。
 */

/** 路由超时语义：默认短超时用于普通读操作，长超时用于分钟级同步任务。 */
export type RouteTimeoutClass = 'default' | 'long'

/** 长耗时路由登记项。 */
export interface LongRouteRule {
    /** 请求方法 */
    readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    /** 路由模板按 `/` 拆分（`:name` 为路径参数段） */
    readonly segments: readonly string[]
}

/**
 * 长耗时路由清单：与 `routes.ts` 中 `timeout: 'long'` 的声明一一对应。
 *
 * 新增长路由时必须同步登记，`defineTimedRoute` 会在声明期断言。
 */
const longRouteRules: readonly LongRouteRule[] = [
    { method: 'POST', segments: ['albums', ':albumId', 'assets', ':seq', 'pixiv', 'sync'] },
    { method: 'GET', segments: ['albums', ':albumId', 'assets', ':seq', 'frame'] },
    { method: 'GET', segments: ['albums', ':albumId', 'assets', ':seq', 'sprite'] },
    { method: 'POST', segments: ['albums', ':albumId', 'assets', ':seq', 'rewrite'] },
    { method: 'POST', segments: ['albums', ':albumId', 'assets', ':seq', 'copy-to'] },
    { method: 'POST', segments: ['albums', ':albumId', 'assets', 'batch'] },
    { method: 'POST', segments: ['albums', ':albumId', 'exports'] },
    { method: 'POST', segments: ['ai', 'benchmark'] },
    { method: 'POST', segments: ['albums', ':albumId', 'ai', 'tag'] },
    { method: 'POST', segments: ['albums', ':albumId', 'vector-index', 'export'] },
    { method: 'POST', segments: ['albums', ':albumId', 'thumbnails', 'warmup'] },
    { method: 'DELETE', segments: ['albums', ':albumId', 'thumbnails'] },
    { method: 'DELETE', segments: ['system', 'cache'] },
    { method: 'POST', segments: ['pixiv', 'export'] },
    { method: 'POST', segments: ['pixiv', 'import'] },
    { method: 'POST', segments: ['pixiv', 'image'] },
    { method: 'POST', segments: ['pixiv', 'ugoira', ':illustId', 'convert'] },
    { method: 'POST', segments: ['albums', ':albumId', 'pixiv', 'fill'] },
    { method: 'DELETE', segments: ['pixiv', 'cache'] },
    { method: 'POST', segments: ['pixiv', 'download'] },
    { method: 'DELETE', segments: ['albums', ':albumId', 'trash'] },
    { method: 'POST', segments: ['imports', 'preview'] },
]

/**
 * 判断实际路径是否匹配路由模板。
 *
 * @param pattern 路由模板段（`:` 开头的段视为路径参数）
 * @param actual 实际路径段
 * @returns 是否匹配
 */
export function matchesRoutePattern(
    pattern: readonly string[],
    actual: readonly string[],
): boolean {
    if (pattern.length !== actual.length) {
        return false
    }
    return pattern.every((segment, index) => segment.startsWith(':') || segment === actual[index])
}

/**
 * 按请求方法与路径解析超时语义。
 *
 * 未登记或未匹配的路由统一返回默认短超时，保证新增路由不会误用长超时。
 *
 * @param method 请求方法
 * @param path 请求路径，可带查询串
 * @returns 超时语义
 */
export function resolveRouteTimeout(
    method: LongRouteRule['method'],
    path: string,
): RouteTimeoutClass {
    const queryIndex = path.indexOf('?')
    const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex)
    if (!pathname.startsWith('/')) {
        return 'default'
    }
    const actual = pathname === '/' ? [] : pathname.slice(1).split('/')
    for (const rule of longRouteRules) {
        if (rule.method === method && matchesRoutePattern(rule.segments, actual)) {
            return 'long'
        }
    }
    return 'default'
}

/**
 * 断言一条 `timeout: 'long'` 的路由已登记在长耗时路由清单里。
 *
 * @param method 请求方法
 * @param path 路由模板
 * @returns 无
 * @throws {TypeError} 未登记时抛出，防止两份清单漂移
 */
export function assertLongRouteRegistered(method: LongRouteRule['method'], path: string): void {
    const segments = path === '/' ? [] : path.slice(1).split('/')
    const registered = longRouteRules.some(
        (rule) => rule.method === method && matchesRoutePattern(rule.segments, segments),
    )
    if (!registered) {
        throw new TypeError(
            `长耗时路由未登记到 route-timeouts：${method} ${path}（preload 按清单解析超时）`,
        )
    }
}
