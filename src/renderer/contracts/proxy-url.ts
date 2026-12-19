/**
 * 三段式代理配置的 URL 组合。
 *
 * 设置里把代理拆成「协议 + 地址 + 端口」三段，消费方（引擎 undici、Electron setProxy、
 * Pixiv 授权会话）统一用本函数拼回 `协议://地址:端口`，避免各处各写一套拼接规则。
 */

/** 三段式代理配置的最小结构。 */
export interface ProxyConfigParts {
    /** 代理协议。 */
    readonly proxyProtocol: 'http' | 'https' | 'socks5'
    /** 代理地址。 */
    readonly proxyHost: string
    /** 代理端口。 */
    readonly proxyPort: number
}

/**
 * 由协议 + 地址 + 端口组合出代理 URL。
 *
 * 地址为空表示未配置，返回空串；调用方据此回退到直连或系统代理。
 *
 * @param config 三段式代理配置
 * @returns `协议://地址:端口`；未配置时为空串
 */
export function buildProxyUrl(config: ProxyConfigParts): string {
    const host = config.proxyHost.trim()
    if (host.length === 0) {
        return ''
    }
    return `${config.proxyProtocol}://${host}:${String(config.proxyPort)}`
}
