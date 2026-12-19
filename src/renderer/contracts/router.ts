import { ZodError, type z } from 'zod'
import type { AppErrorCode, RequestEnvelope, ResponseEnvelope } from './index'

/**
 * 是否校验响应体。
 *
 * 响应校验是纯 CPU 成本：图库一页几百条资产每次都要过一遍 Zod。
 * 开发、测试与显式打开 PX_CONTRACT_CHECK=1 时校验；打包版（NODE_ENV=production）跳过。
 *
 * @returns 需要校验时为 true
 */
function shouldValidateResponse(): boolean {
    if (process.env['PX_CONTRACT_CHECK'] === '1') {
        return true
    }
    return process.env['NODE_ENV'] !== 'production'
}

/**
 * 契约层业务错误。
 *
 * 路由器只原样映射 `AppError`；未知异常统一降级为 `INTERNAL`。
 */
export class AppError extends Error {
    /** 稳定错误码 */
    readonly code: AppErrorCode
    /** 可选诊断信息，不得包含令牌或绝对路径 */
    readonly details?: unknown

    /**
     * 创建业务错误。
     *
     * @param code 稳定错误码
     * @param message 面向用户的错误说明
     * @param details 可选诊断信息
     */
    constructor(code: AppErrorCode, message: string, details?: unknown) {
        super(message)
        this.name = 'AppError'
        this.code = code
        this.details = details
    }
}

/** 路由定义：路径、方法与四类 Zod 校验器。 */
export interface RouteSchema {
    /** 请求方法 */
    readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    /** 路径模板，参数段写作 `:name` */
    readonly path: string
    /** 路径参数校验器 */
    readonly params?: z.ZodType
    /** 查询参数校验器 */
    readonly query?: z.ZodType
    /** 请求体校验器 */
    readonly body?: z.ZodType
    /** 响应校验器 */
    readonly response?: z.ZodType
}

/**
 * 声明一条路由并保留字面量类型。
 *
 * @typeParam R 路由定义的具体字面量类型
 * @param route 路由定义
 * @returns 原样返回的路由定义，供路由表推导参数与响应类型
 */
export function defineRoute<const R extends RouteSchema>(route: R): R {
    return route
}

/** 从路由定义推导路径参数类型。 */
export type ParamsOf<R extends RouteSchema> = R extends { params: infer S extends z.ZodType }
    ? z.output<S>
    : Record<string, string>

/** 从路由定义推导查询参数类型。 */
export type QueryOf<R extends RouteSchema> = R extends { query: infer S extends z.ZodType }
    ? z.output<S>
    : Record<string, string>

/** 从路由定义推导请求体类型。 */
export type BodyOf<R extends RouteSchema> = R extends { body: infer S extends z.ZodType }
    ? z.output<S>
    : unknown

/** 从路由定义推导响应类型。 */
export type ResponseOf<R extends RouteSchema> = R extends { response: infer S extends z.ZodType }
    ? z.output<S>
    : unknown

/** 请求上下文。 */
export interface RequestContext<P = unknown, Q = unknown, B = unknown> {
    /** 请求 ID */
    readonly requestId: string
    /** 请求方法 */
    readonly method: RouteSchema['method']
    /** 去掉查询串的路径 */
    readonly path: string
    /** 路径参数，处理器中为校验后的值 */
    params: P
    /** 查询参数，处理器中为校验后的值 */
    query: Q
    /** 请求体，处理器中为校验后的值 */
    body: B
    /** 中间件共享状态 */
    readonly state: Record<string, unknown>
    /** 取消信号 */
    readonly signal: AbortSignal
    /** 命中的路由定义 */
    readonly route: RouteSchema
}

/** 路由处理器。 */
export type RouteHandler<R extends RouteSchema> = (
    ctx: RequestContext<ParamsOf<R>, QueryOf<R>, BodyOf<R>>,
) => Promise<ResponseOf<R>> | ResponseOf<R>

/** Koa 风格中间件。 */
export type Middleware = (ctx: RequestContext, next: () => Promise<void>) => Promise<void>

/** 路由表接口。 */
export interface Router {
    /**
     * 追加中间件，按注册顺序形成洋葱模型。
     *
     * @param middleware 中间件
     * @returns 路由器本身
     */
    use(middleware: Middleware): Router

    /**
     * 注册 GET 路由。
     *
     * @param route 路由定义
     * @param handler 处理器
     * @returns 路由器本身
     */
    get<R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router

    /**
     * 注册 POST 路由。
     *
     * @param route 路由定义
     * @param handler 处理器
     * @returns 路由器本身
     */
    post<R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router

    /**
     * 注册 PATCH 路由。
     *
     * @param route 路由定义
     * @param handler 处理器
     * @returns 路由器本身
     */
    patch<R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router

    /**
     * 注册 PUT 路由。
     *
     * @param route 路由定义
     * @param handler 处理器
     * @returns 路由器本身
     */
    put<R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router

    /**
     * 注册 DELETE 路由。
     *
     * @param route 路由定义
     * @param handler 处理器
     * @returns 路由器本身
     */
    delete<R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router

    /**
     * 移除一条已注册路由。
     *
     * 模块卸载时按自己注册的集合调用，避免残留处理器。
     *
     * @param route 至少包含方法与路径的路由标识
     * @returns 确实移除时为 true
     */
    remove(route: Pick<RouteSchema, 'method' | 'path'>): boolean

    /** 已注册的路由定义。 */
    readonly routes: readonly RouteSchema[]

    /**
     * 处理一个请求信封。
     *
     * @param envelope 请求信封
     * @param options 取消信号；传输层断开或超时后中止仍在执行的处理
     * @returns 响应信封
     */
    handle(
        envelope: RequestEnvelope,
        options?: { signal?: AbortSignal },
    ): Promise<ResponseEnvelope<unknown>>
}

/** 路径段。 */
type PathSegment =
    | { readonly kind: 'static'; readonly value: string }
    | { readonly kind: 'param'; readonly name: string }

/** 已编译注册项。 */
interface Registration {
    readonly route: RouteSchema
    readonly handler: (ctx: RequestContext) => unknown
    readonly segments: readonly PathSegment[]
}

/**
 * 编译路径模板。
 *
 * @param path 以 `/` 开头的路径模板
 * @returns 路径段
 * @throws {TypeError} 路径格式非法时抛出
 */
function compilePath(path: string): readonly PathSegment[] {
    if (!path.startsWith('/') || path.includes('?') || path.includes('#')) {
        throw new TypeError(`路由路径必须是以 / 开头且不含查询串的模板：${path}`)
    }
    if (path === '/') {
        return []
    }
    return path
        .slice(1)
        .split('/')
        .map((segment) => {
            if (segment.length === 0 || segment.includes('*')) {
                throw new TypeError(`路由路径非法：${path}`)
            }
            if (segment.startsWith(':')) {
                return { kind: 'param', name: segment.slice(1) } satisfies PathSegment
            }
            return { kind: 'static', value: segment } satisfies PathSegment
        })
}

/**
 * 拆出路径与查询串。
 *
 * @param path 原始路径
 * @returns 路径与查询串
 */
function splitPath(path: string): { pathname: string; search: string } {
    const index = path.indexOf('?')
    return index === -1
        ? { pathname: path, search: '' }
        : { pathname: path.slice(0, index), search: path.slice(index + 1) }
}

/**
 * 解析查询串。
 *
 * @param search 查询串
 * @returns 字符串键值对
 */
function parseSearch(search: string): Record<string, string> {
    const query: Record<string, string> = {}
    for (const [key, value] of new URLSearchParams(search)) {
        query[key] = value
    }
    return query
}

/**
 * 把 Zod 错误压缩为安全诊断信息。
 *
 * @param error Zod 错误
 * @returns 路径与消息数组
 */
function formatIssues(error: ZodError): readonly { path: string; message: string }[] {
    return error.issues.map((issue) => ({
        path: issue.path.map((key) => String(key)).join('.'),
        message: issue.message,
    }))
}

/**
 * 执行 Koa 风格中间件链。
 *
 * @param middlewares 中间件
 * @param ctx 请求上下文
 * @param terminal 末端处理器
 * @returns 无
 * @throws {AppError} 重复调用 next 时抛出
 */
async function runMiddleware(
    middlewares: readonly Middleware[],
    ctx: RequestContext,
    terminal: () => Promise<void>,
): Promise<void> {
    let lastIndex = -1
    const dispatch = async (index: number): Promise<void> => {
        if (index <= lastIndex) {
            throw new AppError('INTERNAL', '中间件重复调用了 next()')
        }
        lastIndex = index
        const middleware = middlewares[index]
        if (!middleware) {
            await terminal()
            return
        }
        await middleware(ctx, () => dispatch(index + 1))
    }
    await dispatch(0)
}

/** 路由器选项。 */
export interface RouterOptions {
    /**
     * 未知异常回调，用于记录原始错误。
     *
     * 回调只用于诊断，异常仍会以 `INTERNAL` 返回给调用方。
     *
     * @param error 原始异常
     * @param request 请求信封
     */
    readonly onUnknownError?: (error: unknown, request: RequestEnvelope) => void
}

/**
 * 创建路由器。
 *
 * @param options 路由器选项
 * @returns 空路由表
 */
export function createRouter(options: RouterOptions = {}): Router {
    const registrations: Registration[] = []
    /** 按段数分桶的编译期索引：请求只与同段数的路由比较，避免 119 条全扫。 */
    const buckets = new Map<number, Registration[]>()
    const middlewares: Middleware[] = []

    const addToBucket = (registration: Registration): void => {
        const count = registration.segments.length
        const bucket = buckets.get(count)
        if (bucket) {
            bucket.push(registration)
        } else {
            buckets.set(count, [registration])
        }
    }

    const removeFromBucket = (registration: Registration): void => {
        const count = registration.segments.length
        const bucket = buckets.get(count)
        if (!bucket) {
            return
        }
        const index = bucket.indexOf(registration)
        if (index >= 0) {
            bucket.splice(index, 1)
        }
    }

    const register = <R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router => {
        const segments = compilePath(route.path)
        if (
            registrations.some(
                (item) => item.route.method === route.method && item.route.path === route.path,
            )
        ) {
            throw new TypeError(`路由重复注册：${route.method} ${route.path}`)
        }
        const registration: Registration = {
            route,
            segments,
            handler: handler as (ctx: RequestContext) => unknown,
        }
        registrations.push(registration)
        addToBucket(registration)
        return router
    }

    const router: Router = {
        routes: [],
        use(middleware) {
            middlewares.push(middleware)
            return router
        },
        get(route, handler) {
            return register(route, handler)
        },
        post(route, handler) {
            return register(route, handler)
        },
        patch(route, handler) {
            return register(route, handler)
        },
        put(route, handler) {
            return register(route, handler)
        },
        delete(route, handler) {
            return register(route, handler)
        },
        remove(route) {
            const index = registrations.findIndex(
                (item) => item.route.method === route.method && item.route.path === route.path,
            )
            if (index < 0) {
                return false
            }
            const [removed] = registrations.splice(index, 1)
            if (removed) {
                removeFromBucket(removed)
            }
            return true
        },
        async handle(envelope, requestOptions) {
            const { pathname, search } = splitPath(envelope.path)
            const query = { ...parseSearch(search), ...envelope.query }
            const actual = pathname === '/' ? [] : pathname.slice(1).split('/')

            const matched: { registration: Registration; params: Record<string, string> }[] = []
            for (const registration of buckets.get(actual.length) ?? []) {
                const params: Record<string, string> = {}
                let ok = true
                for (const [index, segment] of registration.segments.entries()) {
                    const value = actual[index]
                    if (value === undefined) {
                        ok = false
                        break
                    }
                    if (segment.kind === 'static') {
                        if (segment.value !== value) {
                            ok = false
                            break
                        }
                        continue
                    }
                    try {
                        params[segment.name] = decodeURIComponent(value)
                    } catch {
                        return {
                            ok: false,
                            error: { code: 'BAD_REQUEST', message: '路径参数编码非法' },
                        }
                    }
                }
                if (ok) {
                    matched.push({ registration, params })
                }
            }

            if (matched.length === 0) {
                return {
                    ok: false,
                    error: { code: 'NOT_FOUND', message: `未找到路由：${pathname}` },
                }
            }
            const hit = matched.find((item) => item.registration.route.method === envelope.method)
            if (!hit) {
                const allowedMethods = [
                    ...new Set(matched.map((item) => item.registration.route.method)),
                ]
                return {
                    ok: false,
                    error: {
                        code: 'METHOD_NOT_ALLOWED',
                        message: `方法 ${envelope.method} 不被支持`,
                        details: { allowedMethods },
                    },
                }
            }

            const { route, handler } = hit.registration
            const ctx: RequestContext = {
                requestId: envelope.id,
                method: envelope.method,
                path: pathname,
                params: { ...envelope.params, ...hit.params },
                query,
                body: envelope.body,
                state: {},
                signal: requestOptions?.signal ?? new AbortController().signal,
                route,
            }

            if (ctx.signal.aborted) {
                // 传输层已经放弃这个请求：不再进入业务处理，省掉无意义的磁盘与网络开销。
                return {
                    ok: false,
                    error: { code: 'UNAVAILABLE', message: '请求已取消' },
                }
            }

            let result: unknown
            const terminal = async (): Promise<void> => {
                ctx.params = route.params ? route.params.parse(ctx.params) : ctx.params
                ctx.query = route.query ? route.query.parse(ctx.query) : ctx.query
                ctx.body = route.body ? route.body.parse(ctx.body) : ctx.body
                const produced = await handler(ctx)
                if (!route.response) {
                    result = produced
                    return
                }
                if (!shouldValidateResponse()) {
                    result = produced
                    return
                }
                const parsed = route.response.safeParse(produced)
                if (!parsed.success) {
                    throw new AppError('INTERNAL', '响应数据不符合契约', formatIssues(parsed.error))
                }
                result = parsed.data
            }

            try {
                await runMiddleware(middlewares, ctx, terminal)
            } catch (error) {
                if (error instanceof AppError) {
                    return {
                        ok: false,
                        error:
                            error.details === undefined
                                ? { code: error.code, message: error.message }
                                : {
                                      code: error.code,
                                      message: error.message,
                                      details: error.details,
                                  },
                    }
                }
                if (error instanceof ZodError) {
                    return {
                        ok: false,
                        error: {
                            code: 'BAD_REQUEST',
                            message: '请求参数校验失败',
                            details: formatIssues(error),
                        },
                    }
                }
                try {
                    options.onUnknownError?.(error, {
                        id: envelope.id,
                        method: route.method,
                        path: ctx.path,
                        params: envelope.params,
                        query,
                        body: envelope.body,
                    })
                } catch {
                    // 诊断回调失败不影响响应。
                }
                return { ok: false, error: { code: 'INTERNAL', message: '内部错误' } }
            }

            return { ok: true, data: result }
        },
    }

    Object.defineProperty(router, 'routes', {
        get: () => registrations.map((item) => item.route),
    })

    return router
}
