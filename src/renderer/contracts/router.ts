import { ZodError, type z } from 'zod'
import type { AppErrorCode, KernelRequest, KernelResponse } from './index'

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

/** 命令定义：命令名与四类 Zod 校验器。 */
export interface RouteSchema {
    /** 领域命令名（唯一，不再使用 HTTP 方法/路径） */
    readonly command: string
    /** 路径参数校验器 */
    readonly params?: z.ZodType
    /** 查询参数校验器 */
    readonly query?: z.ZodType
    /** 请求体校验器 */
    readonly body?: z.ZodType
    /** 响应校验器 */
    readonly response?: z.ZodType
    /** 超时语义 */
    readonly timeout?: 'default' | 'long'
}

/**
 * 声明一条命令并保留字面量类型。
 *
 * @typeParam R 命令定义的具体字面量类型
 * @param route 命令定义
 * @returns 原样返回的命令定义，供调用方推导参数与响应类型
 */
export function defineRoute<const R extends RouteSchema>(route: R): R {
    return route
}

/** 从命令定义推导参数类型。 */
type ParamsOf<R extends RouteSchema> = R extends { params: infer S extends z.ZodType }
    ? z.output<S>
    : Record<string, string>

/** 从命令定义推导查询参数类型。 */
type QueryOf<R extends RouteSchema> = R extends { query: infer S extends z.ZodType }
    ? z.output<S>
    : Record<string, string>

/** 从命令定义推导请求体类型。 */
type BodyOf<R extends RouteSchema> = R extends { body: infer S extends z.ZodType }
    ? z.output<S>
    : unknown

/** 从命令定义推导响应类型。 */
export type ResponseOf<R extends RouteSchema> = R extends { response: infer S extends z.ZodType }
    ? z.output<S>
    : unknown

/** 命令执行上下文。 */
interface RequestContext<P = unknown, Q = unknown, B = unknown> {
    /** 请求 ID */
    readonly requestId: string
    /** 命令名 */
    readonly command: string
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
    /** 命中的命令定义 */
    readonly route: RouteSchema
}

/** 命令处理器。 */
type RouteHandler<R extends RouteSchema> = (
    ctx: RequestContext<ParamsOf<R>, QueryOf<R>, BodyOf<R>>,
) => Promise<ResponseOf<R>> | ResponseOf<R>

/** Koa 风格中间件。 */
type Middleware = (ctx: RequestContext, next: () => Promise<void>) => Promise<void>

/** 命令表接口。 */
export interface Router {
    /**
     * 追加中间件，按注册顺序形成洋葱模型。
     *
     * @param middleware 中间件
     * @returns 路由器本身
     */
    use(middleware: Middleware): Router

    /**
     * 注册一条命令。
     *
     * @param route 命令定义
     * @param handler 处理器
     * @returns 路由器本身
     */
    on<R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router

    /**
     * 移除一条已注册命令。
     *
     * @param route 至少包含命令名的定义
     * @returns 确实移除时为 true
     */
    remove(route: Pick<RouteSchema, 'command'>): boolean

    /** 已注册的命令定义。 */
    readonly routes: readonly RouteSchema[]

    /**
     * 处理一条命令请求。
     *
     * @param request 命令请求
     * @param options 取消信号；传输层断开或超时后中止仍在执行的处理
     * @returns 命令响应
     */
    handle(
        request: KernelRequest,
        options?: { signal?: AbortSignal },
    ): Promise<KernelResponse<unknown>>
}

/** 路由器选项。 */
export interface RouterOptions {
    /**
     * 是否校验响应体。
     *
     * 响应校验是纯 CPU 成本：图库一页几百条资产每次都要过一遍 Zod。
     * 由宿主显式注入（开发/测试或 PX_CONTRACT_CHECK=1 时打开，打包版关闭），
     * 不再依赖运行时 NODE_ENV。
     */
    readonly validateResponse?: boolean
    /**
     * 未知异常回调，用于记录原始错误。
     *
     * 回调只用于诊断，异常仍会以 `INTERNAL` 返回给调用方。
     *
     * @param error 原始异常
     * @param request 请求上下文
     */
    readonly onUnknownError?: (
        error: unknown,
        request: {
            readonly id: string
            readonly command: string
            readonly params: Record<string, string>
            readonly query: Record<string, string>
            readonly body: unknown
        },
    ) => void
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

interface Registration {
    readonly route: RouteSchema
    readonly handler: (ctx: RequestContext) => unknown
}

/** 未传入取消信号时复用的只读信号，避免每请求创建一个不会被触发的 AbortController。 */
const neverAbortedSignal = new AbortController().signal

/**
 * 创建命令路由器。
 *
 * @param options 路由器选项
 * @returns 空命令表
 */
export function createRouter(options: RouterOptions = {}): Router {
    const registrations = new Map<string, Registration>()
    const middlewares: Middleware[] = []
    const validateResponse = options.validateResponse !== false

    const register = <R extends RouteSchema>(route: R, handler: RouteHandler<R>): Router => {
        if (registrations.has(route.command)) {
            throw new TypeError(`命令重复注册：${route.command}`)
        }
        registrations.set(route.command, {
            route,
            handler: handler as (ctx: RequestContext) => unknown,
        })
        return router
    }

    const router: Router = {
        get routes() {
            return [...registrations.values()].map((item) => item.route)
        },
        use(middleware) {
            middlewares.push(middleware)
            return router
        },
        on(route, handler) {
            return register(route, handler)
        },
        remove(route) {
            return registrations.delete(route.command)
        },
        async handle(request, requestOptions) {
            const registration = registrations.get(request.command)
            if (!registration) {
                return {
                    ok: false,
                    error: {
                        code: 'NOT_FOUND',
                        message: `未找到命令：${request.command}`,
                    },
                }
            }
            const { route, handler } = registration
            const ctx: RequestContext = {
                requestId: request.id,
                command: request.command,
                params: { ...request.params },
                query: { ...request.query },
                body: request.body,
                state: {},
                signal: requestOptions?.signal ?? neverAbortedSignal,
                route,
            }

            if (ctx.signal.aborted) {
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
                if (!route.response || !validateResponse) {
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
                        id: request.id,
                        command: request.command,
                        params: request.params,
                        query: request.query,
                        body: request.body,
                    })
                } catch {
                    // 诊断回调失败不影响响应。
                }
                return { ok: false, error: { code: 'INTERNAL', message: '内部错误' } }
            }

            return { ok: true, data: result }
        },
    }

    return router
}
