/**
 * 生成图片候选地址。
 *
 * 默认只走官方图床；配置自定义图床后先试自定义地址，失败再回落官方。
 * 自定义值支持纯域名（替换主机名）或 https 前缀（拼接原图路径）。
 *
 * @param url 原始图片地址
 * @param customHost 用户配置的自定义图床，空字符串表示只走官方
 * @returns 候选地址列表
 */
export function pixivImageCandidates(url: string, customHost = ''): string[] {
    const original = parsePximgUrl(url)
    if (!original) {
        return [url]
    }
    const custom = buildCustomCandidate(original, customHost)
    if (!custom || custom === original.toString()) {
        return [url]
    }
    // 自定义图床优先；官方兜底，避免自建镜像临时不可用时整页空白。
    return [custom, url]
}

/**
 * 解析只针对 pximg 图床的原始地址。
 *
 * @param url 原始图片地址
 * @returns 解析结果；不是 pximg 图床时为 null
 */
function parsePximgUrl(url: string): URL | null {
    try {
        const parsed = new URL(url)
        if (parsed.hostname !== 'i.pximg.net' && parsed.hostname !== 's.pximg.net') {
            return null
        }
        return parsed
    } catch {
        return null
    }
}

/**
 * 把自定义图床配置转换成实际候选地址。
 *
 * @param original 原始图片地址；不是 pximg 时为 null
 * @param customHost 用户配置的自定义图床
 * @returns 候选地址；配置为空或非法时为 null
 */
function buildCustomCandidate(original: URL | null, customHost: string): string | null {
    if (!original) {
        return null
    }
    const raw = customHost.trim()
    if (raw === '') {
        return null
    }
    // 纯域名按「替换主机名」处理，路径与文件名保持不变。
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    if (!hasScheme) {
        if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(raw)) {
            return null
        }
        const next = new URL(original.toString())
        next.host = raw
        return next.protocol === 'https:' ? next.toString() : null
    }
    let base: URL
    try {
        base = new URL(raw)
    } catch {
        return null
    }
    if (base.protocol !== 'https:') {
        return null
    }
    const prefix = base.toString().replace(/\/$/, '')
    const suffix = `${original.pathname}${original.search}`
    return `${prefix}${suffix}`
}
