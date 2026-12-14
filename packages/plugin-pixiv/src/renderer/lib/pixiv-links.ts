import type { PixivSpotlight } from '@picturex/contracts'

/**
 * 把官方特辑条目换算成可交给系统浏览器的绝对地址。
 *
 * 上游在不同环境下可能给完整地址、相对路径或空值：完整地址原样保留，
 * 相对路径按 pixiv.net 补全，http 一律升级到 https（主进程只放行 https）。
 *
 * @param item 特辑条目
 * @returns 可打开的 https 地址；无法构造时为 null
 */
export function spotlightArticleUrl(
    item: Pick<PixivSpotlight, 'id' | 'articleUrl'>,
): string | null {
    const raw = item.articleUrl.trim()
    const candidate = raw.length > 0 ? raw : item.id.length > 0 ? `/spotlight/${item.id}` : ''
    if (candidate === '') {
        return null
    }
    try {
        const url = new URL(candidate, 'https://www.pixiv.net')
        if (url.protocol !== 'https:') {
            url.protocol = 'https:'
        }
        return url.toString()
    } catch {
        return null
    }
}
