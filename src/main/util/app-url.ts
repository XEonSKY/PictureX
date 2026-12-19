/**
 * 判断地址是否属于应用自身的同源地址。
 *
 * 逐项比较协议、主机与路径前缀，避免 http://localhost:5173@evil.com 这类
 * 仅靠字符串前缀匹配就能通过的攻击地址。
 *
 * @param url 待判断地址
 * @param expected 期望的基地址
 * @returns 是否同源且位于同一路径前缀下
 */
export function isSameAppUrl(url: string, expected: string): boolean {
    try {
        const actual = new URL(url)
        const base = new URL(expected)
        if (actual.protocol !== base.protocol || actual.host !== base.host) {
            return false
        }
        const basePath = base.pathname.replace(/\/+$/, '')
        const actualPath = actual.pathname.replace(/\/+$/, '')
        return actualPath === basePath || actualPath.startsWith(`${basePath}/`)
    } catch {
        return false
    }
}
