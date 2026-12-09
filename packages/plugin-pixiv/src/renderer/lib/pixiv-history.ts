import type { PixivViewerQueueItem } from './pixiv-viewer'

/** 浏览历史存储键。 */
const storageKey = 'picturex.pixiv.history.v1'

/** 最多保留的条数。 */
const maxEntries = 100

/** 一条浏览历史。 */
export interface PixivHistoryEntry {
    /** 作品号 */
    illustId: string
    /** 标题 */
    title: string
    /** 作者昵称 */
    userName: string
    /** 缩略图 */
    thumbUrl: string | null
    /** 页数 */
    pageCount: number
    /** 是否动图 */
    isUgoira: boolean
    /** 浏览时间 */
    viewedAt: number
}

/**
 * 读取浏览历史。
 *
 * @returns 按时间倒序的历史；存储损坏时返回空数组
 */
export function readPixivHistory(): PixivHistoryEntry[] {
    try {
        const raw = localStorage.getItem(storageKey)
        if (!raw) {
            return []
        }
        const parsed = JSON.parse(raw) as unknown
        if (!Array.isArray(parsed)) {
            return []
        }
        const entries: PixivHistoryEntry[] = []
        for (const item of parsed) {
            if (typeof item !== 'object' || item === null) {
                continue
            }
            const value = item as Partial<PixivHistoryEntry>
            if (typeof value.illustId !== 'string' || value.illustId === '') {
                continue
            }
            entries.push({
                illustId: value.illustId,
                title: typeof value.title === 'string' ? value.title : '',
                userName: typeof value.userName === 'string' ? value.userName : '',
                thumbUrl: typeof value.thumbUrl === 'string' ? value.thumbUrl : null,
                pageCount: typeof value.pageCount === 'number' ? value.pageCount : 1,
                isUgoira: value.isUgoira === true,
                viewedAt: typeof value.viewedAt === 'number' ? value.viewedAt : 0,
            })
        }
        return entries
    } catch {
        return []
    }
}

/**
 * 记录一次浏览；同一作品只保留最新一条。
 *
 * @param item 查看器队列项
 * @returns 无
 */
export function recordPixivHistory(item: PixivViewerQueueItem): void {
    try {
        const entries = readPixivHistory().filter((entry) => entry.illustId !== item.illustId)
        entries.unshift({
            illustId: item.illustId,
            title: item.title,
            userName: item.userName,
            thumbUrl: item.thumbUrl,
            pageCount: item.pageCount,
            isUgoira: item.isUgoira,
            viewedAt: Date.now(),
        })
        localStorage.setItem(storageKey, JSON.stringify(entries.slice(0, maxEntries)))
    } catch {
        // 存储被禁用时静默跳过，浏览历史不是核心功能。
    }
}
