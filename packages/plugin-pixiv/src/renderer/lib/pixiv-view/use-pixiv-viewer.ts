import { onDeactivated, ref, type Ref } from 'vue'
import type { PixivWorkSummary } from '@picturex/contracts'
import { listPixivWorks } from '../../api/pixiv'
import { recordPixivHistory } from '../pixiv-history'
import type { PixivViewerQueueItem, PixivWorkOpenRequest } from '../pixiv-viewer'
import type { PixivSeriesTarget } from './use-pixiv-navigation'

/** 作品查看器的首帧摘要。 */
interface PixivViewerSeed {
    /** 标题 */
    title: string
    /** 作者昵称 */
    userName: string
    /** 标签 */
    tags: string[]
}

/** 查看器队列组合式的参数。 */
export interface UsePixivViewerOptions {
    /** 进入标签页 */
    openTag: (tag: string) => void
    /** 进入系列页 */
    openSeries: (target: PixivSeriesTarget) => void
}

/** 查看器队列状态。 */
export interface PixivViewerState {
    /** 正在浏览的作品号；空字符串表示关闭 */
    viewerIllustId: Ref<string>
    /** 查看器的首帧摘要 */
    viewerSeed: Ref<PixivViewerSeed | null>
    /** 查看器队列 */
    viewerQueue: Ref<PixivViewerQueueItem[]>
    /** 点击项在队列中的下标 */
    viewerQueueIndex: Ref<number>
    /** 队列之后调用方是否还有更多数据 */
    viewerHasMore: Ref<boolean>
    /** 作品库卡片点击 */
    onSelectWork: (request: PixivWorkOpenRequest) => void
    /** 作者页与标签页卡片点击 */
    onSelectIllust: (request: PixivWorkOpenRequest) => void
    /** 关闭查看器并清空队列 */
    closeViewer: () => void
    /** 查看器滚到队列末尾时续页 */
    onViewerRequestMore: () => Promise<void>
    /** 查看器里点标签：先收起查看器，再进入标签页 */
    openTagFromViewer: (tag: string) => void
    /** 从作品查看器打开系列 */
    openSeriesFromViewer: (target: {
        id: string
        title: string
        authorId: string
        authorName: string
    }) => Promise<void>
}

/**
 * 管理图片查看器的队列、续页与标签/系列跳转。
 *
 * 点作品一律留在 Pixiv 页打开查看器：队列就是调用方当前可见的列表，
 * 已下载的页从本机读取，缺页才走上游代理。
 *
 * @param options 查看器内的跳转回调
 * @returns 查看器状态与交互方法
 */
export function usePixivViewer(options: UsePixivViewerOptions): PixivViewerState {
    /** 查看器正在浏览的作品号；空字符串表示关闭。 */
    const viewerIllustId = ref('')
    /** 查看器的首帧摘要，避免打开瞬间标题空一下。 */
    const viewerSeed = ref<PixivViewerSeed | null>(null)
    /** 查看器队列：打开时调用方当前可见的列表。 */
    const viewerQueue = ref<PixivViewerQueueItem[]>([])
    /** 点击项在队列中的下标。 */
    const viewerQueueIndex = ref(-1)
    /** 队列之后调用方是否还有更多数据。 */
    const viewerHasMore = ref(false)
    /** 续页回调：调用方加载下一页并返回追加后的完整队列。 */
    const viewerLoadMore = ref<(() => Promise<PixivViewerQueueItem[]>) | null>(null)
    /** 续页请求是否在途。 */
    let viewerLoadingMore = false

    /**
     * 关闭查看器并清空队列，避免下次打开沿用上一次的列表。
     *
     * @returns 无
     */
    function closeViewer(): void {
        viewerIllustId.value = ''
        viewerSeed.value = null
        viewerQueue.value = []
        viewerQueueIndex.value = -1
        viewerHasMore.value = false
        viewerLoadMore.value = null
    }

    /**
     * 查看器滚到队列末尾：让调用方续页，并把新项追加进队列。
     *
     * 追加成功与否都回落一次「还有没有更多」：调用方返回的队列没变长就认为到底了。
     *
     * @returns 无
     */
    async function onViewerRequestMore(): Promise<void> {
        if (viewerLoadingMore) {
            return
        }
        const loader = viewerLoadMore.value
        if (!loader) {
            viewerHasMore.value = false
            return
        }
        viewerLoadingMore = true
        try {
            const next = await loader()
            if (next.length > viewerQueue.value.length) {
                viewerQueue.value = next
                return
            }
            viewerHasMore.value = false
        } catch {
            // 续页失败与到底同一处理：留在最后一页并提示到底，不弹阻塞式错误。
            viewerHasMore.value = false
        } finally {
            viewerLoadingMore = false
        }
    }

    /**
     * 点击作品：直接在本页打开图片查看器。
     *
     * 不再跳相册：查看器按队列浏览，已下载的页从本机读取，缺页才走上游代理。
     *
     * @param request 点击请求：作品号、当前可见队列与续页回调
     * @returns 无
     */
    async function openWork(request: PixivWorkOpenRequest): Promise<void> {
        if (!request.illustId) {
            return
        }
        // 点作品一律留在 Pixiv 页打开图片查看器，任何情况下都不跳相册。
        const item = request.queue[request.index] ?? null
        if (item) {
            recordPixivHistory(item)
        }
        viewerSeed.value = item
            ? { title: item.title, userName: item.userName, tags: item.tags }
            : null
        viewerQueue.value = request.queue
        viewerQueueIndex.value = request.index
        viewerHasMore.value = request.hasMore
        viewerLoadMore.value = request.loadMore
        viewerIllustId.value = request.illustId
    }

    /**
     * 作品库卡片点击。
     *
     * @param request 点击请求
     * @returns 无
     */
    function onSelectWork(request: PixivWorkOpenRequest): void {
        void openWork(request)
    }

    /**
     * 作者页与标签页卡片点击。
     *
     * @param request 点击请求
     * @returns 无
     */
    function onSelectIllust(request: PixivWorkOpenRequest): void {
        void openWork(request)
    }

    /**
     * 查看器里点标签：先收起查看器，再进入标签页。
     *
     * @param tag 标签原文
     * @returns 无
     */
    function openTagFromViewer(tag: string): void {
        closeViewer()
        options.openTag(tag)
    }

    /**
     * 从作品查看器打开系列：本地篇章按 series_id 现取。
     *
     * 查看器只带系列 ID/标题与作者信息；取不到时仍进入系列页，
     * 由页面显示「本地暂无篇章」而不是停在查看器里。
     *
     * @param target 系列 ID、标题与作者
     * @returns 无
     */
    async function openSeriesFromViewer(target: {
        id: string
        title: string
        authorId: string
        authorName: string
    }): Promise<void> {
        let works: PixivWorkSummary[] = []
        try {
            const page = await listPixivWorks({ seriesId: target.id, limit: 200 })
            works = page.items
        } catch {
            // 取不到篇章时进入空系列页：说明性空态比留在查看器更清楚。
        }
        options.openSeries({ ...target, works })
    }

    // 缓存页不保留作品查看器，切回来停在列表。
    onDeactivated(closeViewer)

    return {
        viewerIllustId,
        viewerSeed,
        viewerQueue,
        viewerQueueIndex,
        viewerHasMore,
        onSelectWork,
        onSelectIllust,
        closeViewer,
        onViewerRequestMore,
        openTagFromViewer,
        openSeriesFromViewer,
    }
}
