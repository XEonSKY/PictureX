/**
 * Web 模式的访问控制与响应硬化。
 *
 * 浏览器与引擎共用同源 HTTP：没有 preload 边界，因此所有状态变更都要求
 * 启动期随机生成的访问令牌，并叠加 Origin/Sec-Fetch-Site 与 Content-Type 校验。
 * 浏览器的令牌只存在于 HttpOnly + SameSite=Strict 的 Cookie 里：页面脚本读不到，
 * 也无法把它写进 URL 或请求头带出同源；非浏览器客户端从数据目录的令牌文件读取。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { INLINE_IMPORT_MAP } from './web-inline-script'
import { WEB_TOKEN_COOKIE } from './web-token'

export { WEB_TOKEN_COOKIE, WEB_TOKEN_HEADER } from './web-token'

/** 引擎 JSON 请求体上限（字节）。 */
export const WEB_JSON_BODY_LIMIT = 8 * 1024 * 1024

/** 请求体超限错误。 */
export class PayloadTooLargeError extends Error {
    /**
     * 构造请求体超限错误。
     *
     * @param limit 允许的最大字节数
     */
    constructor(limit: number) {
        super(`请求体超过上限 ${String(limit)} 字节`)
        this.name = 'PayloadTooLargeError'
    }
}

/** 只读请求头集合。 */
export type RequestHeaders = Record<string, string | string[] | undefined>

/**
 * 读取单值请求头。
 *
 * @param value 请求头原始值
 * @returns 字符串或 undefined
 */
function headerValue(value: string | string[] | undefined): string | undefined {
    if (Array.isArray(value)) {
        return value[0]
    }
    return value
}

/**
 * 判断监听地址是否为本机回环地址。
 *
 * @param host 监听地址
 * @returns 是否为回环地址
 */
export function isLoopbackHost(host: string): boolean {
    const normalized = host.trim().toLowerCase()
    return (
        normalized === '127.0.0.1' ||
        normalized === '::1' ||
        normalized === '[::1]' ||
        normalized === 'localhost'
    )
}

/**
 * 解析绑定地址可用的访问令牌。
 *
 * 非回环地址必须由调用方显式提供令牌，否则拒绝启动，避免把完整引擎暴露到局域网。
 *
 * @param host 监听地址
 * @param envToken 环境变量中的令牌
 * @returns 访问令牌
 * @throws {Error} 非回环地址缺少显式令牌时抛出
 */
export function resolveAccessToken(host: string, envToken: string | undefined): string {
    const explicit = envToken?.trim() ?? ''
    if (explicit !== '') {
        return explicit
    }
    if (!isLoopbackHost(host)) {
        throw new Error(`Web 模式绑定非回环地址 ${host} 时必须设置 PX_WEB_TOKEN，否则拒绝启动`)
    }
    return ''
}

/**
 * 以恒定时间比较令牌。
 *
 * @param expected 期望令牌
 * @param provided 请求携带的令牌
 * @returns 是否一致
 */
export function tokensMatch(expected: string, provided: string | undefined): boolean {
    if (expected === '' || provided === undefined || provided === '') {
        return false
    }
    const left = Buffer.from(expected, 'utf8')
    const right = Buffer.from(provided, 'utf8')
    if (left.length !== right.length) {
        return false
    }
    return timingSafeEqual(left, right)
}

/**
 * 从 Cookie 请求头读取页面令牌。
 *
 * @param cookieHeader Cookie 请求头
 * @returns 令牌或 undefined
 */
export function tokenFromCookie(cookieHeader: string | string[] | undefined): string | undefined {
    const raw = headerValue(cookieHeader)
    if (!raw) {
        return undefined
    }
    for (const part of raw.split(';')) {
        const index = part.indexOf('=')
        if (index < 0) {
            continue
        }
        if (part.slice(0, index).trim() !== WEB_TOKEN_COOKIE) {
            continue
        }
        return decodeURIComponent(part.slice(index + 1).trim())
    }
    return undefined
}

/**
 * 生成下发页面令牌的 Set-Cookie 值。
 *
 * 令牌只在服务端校验：浏览器脚本既读不到它（HttpOnly），也不能把它带出同源
 * （SameSite=Strict）。引擎请求与 SSE 都由浏览器自动携带 Cookie，页面拿不到
 * 令牌本身，也无法把它写进 URL 或请求头。
 *
 * @param token 访问令牌
 * @returns Set-Cookie 值
 */
export function accessTokenCookie(token: string): string {
    return `${WEB_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`
}

/**
 * 校验请求来源是否与当前站点同源。
 *
 * 浏览器跨源请求会带 Origin 与 Sec-Fetch-Site；两者任一不相符即拒绝。
 * 非浏览器客户端不带这两个头，交由令牌校验兜底。
 *
 * @param headers 请求头
 * @returns 是否可信
 */
export function isTrustedRequestOrigin(headers: RequestHeaders): boolean {
    const site = headerValue(headers['sec-fetch-site'])
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
        return false
    }
    const origin = headerValue(headers.origin)
    if (origin === undefined || origin === '') {
        return true
    }
    if (origin === 'null') {
        return false
    }
    let originHost: string
    try {
        originHost = new URL(origin).host
    } catch {
        return false
    }
    const host = headerValue(headers.host)
    return host !== undefined && originHost === host
}

/**
 * 判断状态变更请求是否带有 JSON 内容类型。
 *
 * 跨源简单请求无法设置该类型，缺少它时浏览器会走预检并最终被拒绝。
 *
 * @param headers 请求头
 * @returns 是否为 JSON
 */
export function isJsonContentType(headers: RequestHeaders): boolean {
    const value = headerValue(headers['content-type'])
    if (!value) {
        return false
    }
    return value.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

/**
 * 生成 Web 响应安全头。
 *
 * @param dev 是否开发模式；开发模式需要放宽 HMR 的内联脚本与 WebSocket
 * @returns 响应头
 */
export function securityHeaders(dev: boolean): Record<string, string> {
    // 生产构建的 index.html 带一条静态内联 import map（外部插件的裸模块名映射），
    // 按内容哈希放行；其它内联脚本仍被拒绝，不使用 'unsafe-inline'。
    const importMapHash = createHash('sha256').update(INLINE_IMPORT_MAP, 'utf8').digest('base64')
    const scriptSrc = dev ? "'self' 'unsafe-inline'" : `'self' 'sha256-${importMapHash}'`
    const connectSrc = dev ? "'self' ws: wss:" : "'self'"
    const csp = [
        "default-src 'self'",
        `script-src ${scriptSrc}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "font-src 'self' data:",
        `connect-src ${connectSrc}`,
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
        "form-action 'self'",
    ].join('; ')
    return {
        'content-security-policy': csp,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'permissions-policy':
            'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), payment=()',
        'cross-origin-opener-policy': 'same-origin',
        'x-frame-options': 'DENY',
    }
}

/**
 * 读取有大小上限的请求体。
 *
 * @param stream 请求体可异步迭代对象
 * @param limit 允许的最大字节数
 * @returns UTF-8 文本
 * @throws {PayloadTooLargeError} 超过上限时抛出
 */
export async function readBodyWithLimit(
    stream: AsyncIterable<Buffer | string>,
    limit: number,
): Promise<string> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of stream) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
        size += buffer.byteLength
        if (size > limit) {
            throw new PayloadTooLargeError(limit)
        }
        chunks.push(buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
}
