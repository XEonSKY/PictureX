import { buildProxyUrl, type Settings } from '../../../../renderer/contracts'

/** 需要代理的网络模块。 */
export type NetworkModule = 'models' | 'pixiv' | 'ai' | 'updates'

/** 当前网络设置。 */
let current: Pick<
    Settings,
    'proxyMode' | 'proxyProtocol' | 'proxyHost' | 'proxyPort' | 'proxyScope' | 'proxyModules'
> | null = null

/** 代理客户端缓存，按代理地址复用。 */
const agents = new Map<string, unknown>()

/**
 * 关闭一个缓存的调度器以释放连接池；兼容 undici agent 的 close/destroy。
 *
 * @param agent 调度器实例
 * @returns 无
 */
function closeAgent(agent: unknown): void {
    const maybe = agent as {
        close?: () => Promise<void> | void
        destroy?: () => Promise<void> | void
    }
    try {
        const result = maybe.close?.() ?? maybe.destroy?.()
        void Promise.resolve(result).catch(() => undefined)
    } catch {
        // 关闭失败不影响配置切换。
    }
}

/**
 * 更新引擎侧网络配置。
 *
 * @param settings 应用设置
 * @returns 无
 */
export function configureNetwork(
    settings: Pick<
        Settings,
        'proxyMode' | 'proxyProtocol' | 'proxyHost' | 'proxyPort' | 'proxyScope' | 'proxyModules'
    >,
): void {
    const previous = current
    current = settings
    // 代理配置变化时关闭旧调度器并清空缓存，避免旧代理连接被复用或多次切换后无限累积（ENG-19）。
    if (agents.size > 0 && JSON.stringify(previous) !== JSON.stringify(settings)) {
        for (const agent of agents.values()) {
            closeAgent(agent)
        }
        agents.clear()
    }
}

/**
 * 解析模块实际使用的代理地址。
 *
 * @param module 网络模块
 * @returns 代理地址；直连时返回 null
 */
export function resolveProxy(module: NetworkModule): string | null {
    if (!current || current.proxyMode === 'none') {
        return null
    }
    if (current.proxyScope === 'modules' && !current.proxyModules[module]) {
        return null
    }
    if (current.proxyMode === 'global') {
        return buildProxyUrl(current) || null
    }
    // 引擎进程无法直接读取系统代理，沿用环境变量作为系统代理的等价来源。
    const env =
        process.env['HTTPS_PROXY'] ??
        process.env['https_proxy'] ??
        process.env['HTTP_PROXY'] ??
        process.env['http_proxy']
    return env && env.trim().length > 0 ? env.trim() : null
}

/**
 * 遮挡代理地址里的账号密码，用于日志与界面展示。
 *
 * @param value 代理地址
 * @returns 已脱敏的地址；非法 URL 只做保守替换
 */
export function redactProxy(value: string): string {
    const trimmed = value.trim()
    if (trimmed.length === 0) {
        return trimmed
    }
    try {
        const url = new URL(trimmed)
        if (url.username.length === 0 && url.password.length === 0) {
            return trimmed
        }
        url.username = '***'
        url.password = '***'
        return url.toString()
    } catch {
        return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1***@')
    }
}

/**
 * 描述模块当前实际使用的代理，供启动与同步日志自检。
 *
 * 返回值会写进日志，因此必须经过脱敏，避免代理账号密码落盘。
 *
 * @param module 网络模块
 * @returns 代理地址（已脱敏）；直连时返回 direct
 */
export function describeProxy(module: NetworkModule): string {
    const proxy = resolveProxy(module)
    return proxy ? redactProxy(proxy) : 'direct'
}

/**
 * 获取或创建指定代理的调度器。
 *
 * @param proxy 代理地址
 * @returns undici 调度器
 */
async function dispatcherFor(proxy: string): Promise<unknown> {
    const cached = agents.get(proxy)
    if (cached) {
        return cached
    }
    const undici = await import('undici')
    // ProxyAgent 只处理 http/https 代理；SOCKS5 必须走 Socks5ProxyAgent。
    const agent = /^socks5:\/\//i.test(proxy)
        ? new undici.Socks5ProxyAgent(proxy)
        : new undici.ProxyAgent(proxy)
    agents.set(proxy, agent)
    return agent
}

/**
 * 按模块发起网络请求，命中代理时走 undici 调度器。
 *
 * @typeParam T 响应类型
 * @param module 网络模块
 * @param input 请求地址
 * @param init 请求初始化
 * @returns Fetch 响应
 */
export async function networkFetch(
    module: NetworkModule,
    input: string | URL | Request,
    init?: RequestInit,
): Promise<Response> {
    const proxy = resolveProxy(module)
    if (!proxy) {
        return fetch(input, init)
    }
    const [{ fetch: undiciFetch }, dispatcher] = await Promise.all([
        import('undici'),
        dispatcherFor(proxy),
    ])
    const response = await undiciFetch(
        input as never,
        {
            ...(init as Record<string, unknown>),
            dispatcher,
        } as never,
    )
    return response as unknown as Response
}

/**
 * 生成绑定到指定模块的 fetch 实现。
 *
 * @param module 网络模块
 * @returns Fetch 函数
 */
export function moduleFetch(module: NetworkModule): typeof fetch {
    return ((input: string | URL | Request, init?: RequestInit) =>
        networkFetch(module, input, init)) as typeof fetch
}
