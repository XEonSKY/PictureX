import { describe, expect, it } from 'vitest'
import { useViewerQueue, type PixivViewerQueueItem } from '../../../src/renderer/lib/pixiv-viewer'

/** 构造一件本地作品。 */
function work(illustId: string): { illustId: string; title: string } {
    return { illustId, title: `作品 ${illustId}` }
}

/** 已加载列表的可变夹具。 */
function sourceOf(ids: string[]): {
    items: { illustId: string; title: string }[]
    cursor: string | null
    calls: number
} {
    return {
        items: ids.map(work),
        cursor: null,
        calls: 0,
    }
}

describe('useViewerQueue', () => {
    it('按当前列表构造队列', () => {
        const source = sourceOf(['1', '2', '3'])
        const queue = useViewerQueue({
            items: () => source.items,
            nextCursor: () => source.cursor,
            loadMore: async () => undefined,
            toQueueItem: (item) => ({
                illustId: item.illustId,
                title: item.title,
                userName: '画师',
                userId: '',
                thumbUrl: null,
                pageCount: 1,
                isUgoira: false,
                tags: [],
            }),
        })

        expect(queue.build().map((item) => item.illustId)).toEqual(['1', '2', '3'])
    })

    it('打开请求带下标与游标状态', () => {
        const source = sourceOf(['1', '2'])
        source.cursor = 'next'
        const queue = useViewerQueue({
            items: () => source.items,
            nextCursor: () => source.cursor,
            loadMore: async () => {
                source.calls += 1
            },
            toQueueItem: (item) => ({
                illustId: item.illustId,
                title: item.title,
                userName: '画师',
                userId: '',
                thumbUrl: null,
                pageCount: 1,
                isUgoira: false,
                tags: [],
            }),
        })

        const request = queue.open({ illustId: '2' })
        expect(request?.index).toBe(1)
        expect(request?.hasMore).toBe(true)
        expect(request?.illustId).toBe('2')
    })

    it('没有更多时 loadMore 为 null，列表里找不到时不打开', () => {
        const source = sourceOf(['1'])
        const queue = useViewerQueue({
            items: () => source.items,
            nextCursor: () => null,
            loadMore: async () => undefined,
            toQueueItem: (item) => ({
                illustId: item.illustId,
                title: item.title,
                userName: '',
                userId: '',
                thumbUrl: null,
                pageCount: 1,
                isUgoira: false,
                tags: [],
            }),
        })

        expect(queue.open({ illustId: '1' })?.loadMore).toBeNull()
        expect(queue.open({ illustId: 'nope' })).toBeNull()
    })

    it('续页后返回追加过的队列', async () => {
        const source = sourceOf(['1'])
        let item: PixivViewerQueueItem | null = null
        const queue = useViewerQueue({
            items: () => source.items,
            nextCursor: () => (source.items.length < 2 ? 'next' : null),
            loadMore: async () => {
                source.items.push(work('2'))
            },
            toQueueItem: (entry) => {
                item = {
                    illustId: entry.illustId,
                    title: entry.title,
                    userName: '',
                    userId: '',
                    thumbUrl: null,
                    pageCount: 1,
                    isUgoira: false,
                    tags: [],
                }
                return item
            },
        })

        const request = queue.open({ illustId: '1' })
        const appended = await request?.loadMore?.()
        expect(appended?.map((entry) => entry.illustId)).toEqual(['1', '2'])
        expect(item).not.toBeNull()
    })
})
