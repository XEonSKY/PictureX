import type { AppErrorCode, RequestEnvelope, ResponseEnvelope } from '@picturex/contracts'
import type { EngineRequestHandler } from './types'

/** WinterTC Fetch 处理函数。 */
export type FetchHandler = (request: Request) => Promise<Response>

/** Fetch 适配器选项。 */
export interface FetchHandlerOptions {
    /** 挂载前缀，命中后从路径中剥离，默认无。 */
    basePath?: string
    /** 请求 ID 生成器，默认 `crypto.randomUUID()`。 */
    requestId?: () => string
}

/** 错误码到 HTTP 状态码的映射。 */
const statusByCode: Record<AppErrorCode, number> = {
    BAD_REQUEST: 400,
    NOT_FOUND: 404,
    METHOD_NOT_ALLOWED: 405,
    CONFLICT: 409,
    UNAVAILABLE: 503,
    RATE_LIMITED: 429,
    UNAUTHORIZED: 401,
    INTERNAL: 500,
}

/**
 * 构造 JSON 响应。
 *
 * @param envelope 响应信封
 * @param status HTTP 状态码
 * @returns Fetch 响应
 */
function jsonResponse(envelope: ResponseEnvelope<unknown>, status: number): Response {
    return new Response(JSON.stringify(envelope), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        },
    })
}

/**
 * 把路径前缀从 URL 路径中剥离。
 *
 * @param pathname 原始路径
 * @param basePath 前缀
 * @returns 剥离后的路径，至少为 `/`
 */
function stripBasePath(pathname: string, basePath: string): string {
    if (!basePath || basePath === '/') {
        return pathname
    }
    if (pathname === basePath) {
        return '/'
    }
    if (pathname.startsWith(`${basePath}/`)) {
        return pathname.slice(basePath.length)
    }
    return pathname
}

/**
 * 创建符合 WinterTC 标准的 Fetch 处理函数。
 *
 * 返回值可直接交给 Bun、Deno、Cloudflare Workers、Hono 等运行时；
 * 也可通过 `createNodeHandler` 挂到 Express / Connect 等 Node 框架。
 *
 * @param handler 引擎请求处理函数
 * @param options 适配器选项
 * @returns Fetch 处理函数
 */
export function createFetchHandler(
    handler: EngineRequestHandler,
    options: FetchHandlerOptions = {},
): FetchHandler {
    const generateId = options.requestId ?? (() => crypto.randomUUID())
    const basePath = (options.basePath ?? '').replace(/\/+$/, '')

    return async (request: Request): Promise<Response> => {
        const url = new URL(request.url)
        const rawMethod = request.method.toUpperCase()
        const method = rawMethod as RequestEnvelope['method']

        let body: unknown
        if (rawMethod !== 'GET' && rawMethod !== 'HEAD') {
            const text = await request.text()
            if (text.length > 0) {
                try {
                    body = JSON.parse(text)
                } catch {
                    return jsonResponse(
                        {
                            ok: false,
                            error: { code: 'BAD_REQUEST', message: '请求体不是合法 JSON' },
                        },
                        400,
                    )
                }
            }
        }

        const envelope: RequestEnvelope = {
            id: generateId(),
            method,
            path: stripBasePath(url.pathname, basePath),
            params: {},
            query: Object.fromEntries(url.searchParams),
            body,
        }

        try {
            const response = await handler(envelope)
            return jsonResponse(response, response.ok ? 200 : statusByCode[response.error.code])
        } catch (error) {
            return jsonResponse(
                {
                    ok: false,
                    error: {
                        code: 'INTERNAL',
                        message: error instanceof Error ? error.message : '引擎处理请求失败',
                    },
                },
                500,
            )
        }
    }
}
