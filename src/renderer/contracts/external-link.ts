/** 允许由渲染层直接交给系统浏览器打开的主机白名单。 */
const ALLOWED_EXTERNAL_HOSTS: readonly string[] = [
    'www.pixiv.net',
    'pixiv.net',
    'accounts.pixiv.net',
    'picturex.xeonsky.com',
    'github.com',
    'www.electronjs.org',
]

/**
 * 判断链接是否允许交给系统浏览器或新窗口打开。
 *
 * 只放行白名单主机的 https 地址：渲染层被注入或模块越权时，
 * 不能借 `openExternal` 打开 `http:`、`javascript:`、`data:` 或任意站点。
 *
 * @param raw 待校验的链接
 * @returns 是否允许打开
 */
export function isAllowedExternalUrl(raw: string): boolean {
    if (raw.trim() === '') {
        return false
    }
    let parsed: URL
    try {
        parsed = new URL(raw)
    } catch {
        return false
    }
    if (parsed.protocol !== 'https:') {
        return false
    }
    // URL 解析会把非法端口、账号信息拒之门外；这里再显式要求没有账号与端口，
    // 避免 https://user@www.pixiv.net 一类伪装链接。
    if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
        return false
    }
    return ALLOWED_EXTERNAL_HOSTS.includes(parsed.hostname.toLowerCase())
}

/**
 * 校验链接并返回规范化地址。
 *
 * @param raw 待校验的链接
 * @returns 通过校验的绝对地址；不合法时返回 null
 */
export function normalizeExternalUrl(raw: string): string | null {
    return isAllowedExternalUrl(raw) ? new URL(raw).toString() : null
}
