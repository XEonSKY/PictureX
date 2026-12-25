/**
 * 命令超时语义类型。
 *
 * 超时现在属于命令定义自身（`route.timeout`），不再维护按 HTTP 方法与路径匹配的清单。
 */
export type RouteTimeoutClass = 'default' | 'long'
