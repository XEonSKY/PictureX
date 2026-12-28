import { lookup as dnsLookup } from 'node:dns'
import type { LookupFunction } from 'node:net'
import type { PixivConnectionMode, PixivConnectionTest } from '../../../renderer/contracts'
import { describeProxy, moduleFetch } from '../../data/net/proxy'

/**
 * 固定地址表。
 *
 * 对齐 PIXEZ 的 compat 增强连接：API / OAuth / 账号指向 Pixiv 源站地址，
 * 图床指向 pximg 源站地址。固定 IP 只替换 DNS 解析，TLS 仍按原始 hostname
 * 发送 SNI 并校验证书，避免域名阻断的同时不放弃中间人防护。
 */
const pixivFixedAddresses: Readonly<Record<string, readonly string[]>> = {
    'app-api.pixiv.net': ['210.140.139.155'],
    'oauth.secure.pixiv.net': ['210.140.139.155'],
    'accounts.pixiv.net': ['210.140.139.155'],
    'i.pximg.net': ['210.140.139.133'],
    's.pximg.net': ['210.140.139.133'],
}

/** 连接测试端点；未携带令牌时返回 401/403，能拿到响应即说明链路可用。 */
const pixivProbeUrl = 'https://app-api.pixiv.net/v1/illust/detail?illust_id=1'

/** 连接测试默认超时毫秒。 */
const probeTimeoutMs = 8000

/** DNS 解析函数，沿用 Node `net` 的 lookup 签名。 */
export type PixivLookup = LookupFunction

/** Pixiv 请求实现的可注入依赖，仅供测试使用。 */
export interface PixivFetchDeps {
    /** 注入 undici fetch */
    readonly undiciFetch?: typeof fetch
    /** 注入增强连接调度器 */
    readonly dispatcher?: unknown
    /** 注入直连 fetch，默认全局 fetch */
    readonly directFetch?: typeof fetch
}

/** 连接测试参数。 */
export interface PixivConnectionProbeOptions {
    /** 注入 fetch 实现，默认按连接方式获取 */
    readonly fetchImpl?: typeof fetch
    /** 注入底层依赖 */
    readonly deps?: PixivFetchDeps
    /** 单次请求超时毫秒 */
    readonly timeoutMs?: number
    /** 注入时钟 */
    readonly now?: () => number
}

/** 当前 Pixiv 连接方式。 */
let currentMode: PixivConnectionMode = 'proxy'

/** 增强连接调度器缓存，按进程复用连接池。 */
let enhancedDispatcher: unknown = null

/**
 * 更新当前 Pixiv 连接方式。
 *
 * @param mode 连接方式
 * @returns 无
 */
export function configurePixivConnection(mode: PixivConnectionMode): void {
    currentMode = mode
}

/**
 * 读取当前 Pixiv 连接方式。
 *
 * @returns 连接方式
 */
export function readPixivConnection(): PixivConnectionMode {
    return currentMode
}

/**
 * 描述一次 Pixiv 请求实际走的网络路径。
 *
 * proxy 模式给出当前生效的代理地址（没有可用代理时为 direct）；direct 与 enhanced
 * 模式本身就不走代理，因此直接写出模式名，便于用户排查「代理到底有没有生效」。
 *
 * @returns 可直接写进日志的一行描述
 */
export function describePixivRequestRoute(): string {
    const mode = readPixivConnection()
    if (mode === 'direct') {
        return 'direct（连接方式 direct）'
    }
    if (mode === 'enhanced') {
        return 'direct（连接方式 enhanced，固定地址）'
    }
    return describeProxy('pixiv')
}

/**
 * 解析需要固定 IP 的主机。
 *
 * @param hostname 主机名
 * @returns 固定地址列表；未固定时返回 null
 */
export function resolvePixivFixedAddress(hostname: string): readonly string[] | null {
    return pixivFixedAddresses[hostname.toLowerCase()] ?? null
}

/**
 * 创建增强连接的 DNS 解析函数。
 *
 * 固定地址只替换 DNS 结果，TLS 的 SNI 与证书校验仍由 undici 按原始 hostname 处理。
 *
 * @param fallback 未固定主机的系统 DNS 解析，默认 `dns.lookup`
 * @returns lookup 函数
 */
export function createPixivLookup(
    fallback: PixivLookup = dnsLookup as unknown as PixivLookup,
): PixivLookup {
    return (hostname, options, callback) => {
        const fixed = resolvePixivFixedAddress(hostname)
        if (fixed && fixed.length > 0) {
            if (options.all === true) {
                callback(
                    null,
                    fixed.map((address) => ({ address, family: 4 })),
                    4,
                )
            } else {
                const first = fixed[0]
                if (first) {
                    callback(null, first, 4)
                } else {
                    fallback(hostname, options, callback)
                }
            }
            return
        }
        fallback(hostname, options, callback)
    }
}

/** 增强连接的 undici connect 选项。 */
export interface PixivEnhancedConnectOptions {
    /** 固定 IP 的 DNS 解析函数 */
    readonly lookup: PixivLookup
    /**
     * 是否校验证书。
     *
     * 固定 IP 只是 DNS 层的替换，TLS 握手仍使用请求 URL 的 hostname，
     * 因此必须保持校验；关闭它会让人冒充 pixiv.net 与 pximg.net。
     */
    readonly rejectUnauthorized: boolean
}

/**
 * 创建增强连接的 connect 选项。
 *
 * 只替换 DNS 解析地址；SNI 与证书主机名由 undici 按原始 hostname 生成，
 * 这里不覆盖 servername。这是直连增强，不经过本地代理进程。
 *
 * @param lookup DNS 解析函数，默认固定地址 lookup
 * @returns connect 选项
 */
export function createPixivConnectOptions(
    lookup: PixivLookup = createPixivLookup(),
): PixivEnhancedConnectOptions {
    return { lookup, rejectUnauthorized: true }
}

/**
 * 获取增强连接调度器，进程内复用同一实例。
 *
 * @returns undici Agent
 */
export async function getPixivEnhancedDispatcher(): Promise<unknown> {
    if (enhancedDispatcher) {
        return enhancedDispatcher
    }
    const { Agent } = await import('undici')
    enhancedDispatcher = new Agent({
        // 固定 IP 的连接池：限制连接数并保持 keep-alive 复用，避免每个请求重做 TCP/TLS 握手。
        connect: createPixivConnectOptions(),
        connections: 8,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
    })
    return enhancedDispatcher
}

/**
 * 创建增强连接 fetch：固定地址失败时回退一次直连。
 *
 * @param deps 注入依赖
 * @returns fetch 实现
 */
function createEnhancedFetch(deps: PixivFetchDeps): typeof fetch {
    const direct: typeof fetch =
        deps.directFetch ??
        ((input: string | URL | Request, init?: RequestInit) => fetch(input, init))
    return async (input, init) => {
        try {
            const fetchImpl: typeof fetch =
                deps.undiciFetch ?? ((await import('undici')).fetch as unknown as typeof fetch)
            const dispatcher =
                deps.dispatcher === undefined ? await getPixivEnhancedDispatcher() : deps.dispatcher
            const response = await fetchImpl(
                input as never,
                {
                    ...(init as Record<string, unknown>),
                    dispatcher,
                } as never,
            )
            return response
        } catch (error) {
            // 调用方主动取消时不重试；固定地址不可达则直连一次。
            if (init?.signal?.aborted === true) {
                throw error
            }
            return direct(input, init)
        }
    }
}

/**
 * 按连接方式获取 Pixiv 请求实现。
 *
 * - proxy：沿用代理设置（`net/proxy`）
 * - direct：全局 fetch
 * - enhanced：undici Agent + 固定 IP lookup，失败回退一次直连
 *
 * @param mode 连接方式，默认当前模式
 * @param deps 注入依赖
 * @returns fetch 实现
 */
export function pixivFetch(
    mode: PixivConnectionMode = readPixivConnection(),
    deps: PixivFetchDeps = {},
): typeof fetch {
    if (mode === 'proxy') {
        return moduleFetch('pixiv')
    }
    if (mode === 'direct') {
        return (
            deps.directFetch ??
            ((input: string | URL | Request, init?: RequestInit) => fetch(input, init))
        )
    }
    return createEnhancedFetch(deps)
}

/**
 * 清理错误信息中的地址与查询串，避免把令牌或完整 URL 泄露到界面与日志。
 *
 * @param error 捕获的错误
 * @returns 可展示的错误说明
 */
function sanitizeProbeError(error: unknown): string {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return '连接超时'
    }
    const message = error instanceof Error ? error.message : String(error)
    const cleaned = message
        .replace(/https?:\/\/\S+/giu, '')
        .replace(/[?&](access_token|refresh_token|token)=\S*/giu, '')
        .trim()
        .slice(0, 200)
    return cleaned.length > 0 ? cleaned : '无法连接 Pixiv 服务'
}

/**
 * 测试指定连接方式是否可用。
 *
 * 使用无令牌的公开端点探测：401/403 等 HTTP 响应也视为连通，只有网络或超时错误按失败处理。
 *
 * @param connection 连接方式
 * @param options 测试参数
 * @returns 测试结果
 */
export async function probePixivConnection(
    connection: PixivConnectionMode,
    options: PixivConnectionProbeOptions = {},
): Promise<PixivConnectionTest> {
    const now = options.now ?? Date.now
    const startedAt = now()
    try {
        const fetchImpl = options.fetchImpl ?? pixivFetch(connection, options.deps)
        const response = await fetchImpl(pixivProbeUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(options.timeoutMs ?? probeTimeoutMs),
        })
        await response.body?.cancel().catch(() => {})
        return {
            ok: true,
            connection,
            latencyMs: Math.max(0, now() - startedAt),
            error: null,
        }
    } catch (error) {
        return {
            ok: false,
            connection,
            latencyMs: Math.max(0, now() - startedAt),
            error: sanitizeProbeError(error),
        }
    }
}
