import type { PixivOnlineWork, PixivWorkSummary } from '@picturex/contracts'
import { upgradePixivThumbUrl } from '../components/pixiv/pixiv-card'

/**
 * 查看器队列项：一件作品在队列里需要的最小信息。
 *
 * 队列由调用方（作品库、作者页本地列表、在线列表）按当前可见列表构造，
 * 查看器只消费这一层，翻页到头时按游标在队列里前后移动。
 */
export interface PixivViewerQueueItem {
    /** 作品号 */
    illustId: string
    /** 作品标题 */
    title: string
    /** 作者昵称 */
    userName: string
    /** 作者 ID；未知时为空串 */
    userId: string
    /** 上游方形缩略图原始地址，必须经代理后展示 */
    thumbUrl: string | null
    /** 作品总页数 */
    pageCount: number
    /** 是否为动图作品 */
    isUgoira: boolean
    /** 原文标签 */
    tags: string[]
}

/**
 * 打开查看器的请求：当前可见队列、点击项下标与续页能力。
 *
 * 续页回调返回追加后的完整队列；调用方没有更多数据时为 null。
 */
export interface PixivWorkOpenRequest {
    /** 被点击的作品号 */
    illustId: string
    /** 当前可见列表构成的队列 */
    queue: PixivViewerQueueItem[]
    /** 点击项在队列中的下标 */
    index: number
    /** 队列之后调用方是否还有更多数据 */
    hasMore: boolean
    /** 续页回调；调用方没有更多数据时为 null */
    loadMore: (() => Promise<PixivViewerQueueItem[]>) | null
}

/**
 * 把本地作品摘要转成队列项。
 *
 * @param work 本地作品摘要
 * @returns 队列项
 */
export function queueItemFromWork(work: PixivWorkSummary): PixivViewerQueueItem {
    return {
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        userId: work.userId ?? '',
        thumbUrl: upgradePixivThumbUrl(work.remoteThumbUrl),
        pageCount: work.pageCount,
        isUgoira: work.isUgoira,
        tags: work.tags,
    }
}

/**
 * 把在线作品转成队列项。
 *
 * @param work 在线作品
 * @returns 队列项
 */
export function queueItemFromOnline(work: PixivOnlineWork): PixivViewerQueueItem {
    return {
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        userId: work.userId ?? '',
        thumbUrl: upgradePixivThumbUrl(work.thumbUrl),
        pageCount: work.pageCount,
        isUgoira: work.isUgoira,
        tags: work.tags,
    }
}

/** 查看器队列的数据来源。 */
export interface ViewerQueueSource<T> {
    /** 当前已加载的列表 */
    items: () => readonly T[]
    /** 下一页游标；null 表示没有更多 */
    nextCursor: () => string | null
    /** 加载下一页并等待完成 */
    loadMore: () => Promise<void>
    /** 把列表项映射成队列项 */
    toQueueItem: (item: T) => PixivViewerQueueItem
}

/** 查看器队列能力。 */
export interface ViewerQueue {
    /** 把当前列表映射成队列 */
    build: () => PixivViewerQueueItem[]
    /** 生成打开查看器的请求；列表里找不到该项时返回 null */
    open: (item: { illustId: string }) => PixivWorkOpenRequest | null
}

/**
 * 把「当前可见列表」适配成查看器队列。
 *
 * 五个 Pixiv 面板共用这一段：队列就是当前已加载列表，
 * 翻页到队列末尾时由宿主续页并把新列表交回查看器。
 *
 * @param source 列表、游标、续页与映射函数
 * @returns 建队列与打开请求
 */
export function useViewerQueue<T extends { illustId: string }>(
    source: ViewerQueueSource<T>,
): ViewerQueue {
    /** 把当前列表映射成队列。 */
    function build(): PixivViewerQueueItem[] {
        return source.items().map(source.toQueueItem)
    }

    /** 生成打开请求；找不到对应项时不打开。 */
    function open(item: { illustId: string }): PixivWorkOpenRequest | null {
        const list = source.items()
        const index = list.findIndex((entry) => entry.illustId === item.illustId)
        if (index < 0) {
            return null
        }
        const hasMore = source.nextCursor() !== null
        return {
            illustId: item.illustId,
            queue: build(),
            index,
            hasMore,
            loadMore: hasMore
                ? async () => {
                      await source.loadMore()
                      return build()
                  }
                : null,
        }
    }

    return { build, open }
}
