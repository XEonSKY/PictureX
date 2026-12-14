import { requestView } from '@picturex/renderer/lib/navigation'

/** 请求打开 Pixiv 作者页的事件名（Pixiv 页已挂载时可即时响应）。 */
export const OPEN_PIXIV_AUTHOR_EVENT = 'px:open-pixiv-author'

/** 请求打开 Pixiv 标签页的事件名（Pixiv 页已挂载时可即时响应）。 */
export const OPEN_PIXIV_TAG_EVENT = 'px:open-pixiv-tag'

/** 待打开的 Pixiv 作者键。 */
let pendingPixivAuthor: string | null = null

/** 待打开的 Pixiv 标签。 */
let pendingPixivTag: string | null = null

/**
 * 请求打开 Pixiv 作者页。
 *
 * 作者键与契约一致：数字作者 ID，或 `name:<昵称>` 的仅本地键。
 * Pixiv 页在其它视图下是卸载的，事件直接派发会丢；这里先存一份，等 Pixiv 页
 * 挂载后取走，同时派发事件供已挂载的 Pixiv 页立即响应。
 *
 * @param authorKey 作者键
 * @returns 无
 */
export function requestOpenPixivAuthor(authorKey: string): void {
    const key = authorKey.trim()
    if (key === '') {
        return
    }
    pendingPixivAuthor = key
    requestView('pixiv')
    window.dispatchEvent(new CustomEvent(OPEN_PIXIV_AUTHOR_EVENT, { detail: key }))
}

/**
 * 取走待打开的 Pixiv 作者键。
 *
 * 用过即清，避免再次进入 Pixiv 页时又跳一次。
 *
 * @returns 待打开的作者键；没有时为 null
 */
export function consumePendingPixivAuthor(): string | null {
    const value = pendingPixivAuthor
    pendingPixivAuthor = null
    return value
}

/**
 * 请求打开 Pixiv 标签页。
 *
 * 与作者页同一套跨视图机制：先存一份待打开标签，再切到 Pixiv 视图并派发事件。
 *
 * @param tag 标签原文
 * @returns 无
 */
export function requestOpenPixivTag(tag: string): void {
    const value = tag.trim()
    if (value === '') {
        return
    }
    pendingPixivTag = value
    requestView('pixiv')
    window.dispatchEvent(new CustomEvent(OPEN_PIXIV_TAG_EVENT, { detail: value }))
}

/**
 * 取走待打开的 Pixiv 标签。
 *
 * 用过即清，避免再次进入 Pixiv 页时又跳一次。
 *
 * @returns 待打开的标签；没有时为 null
 */
export function consumePendingPixivTag(): string | null {
    const value = pendingPixivTag
    pendingPixivTag = null
    return value
}
