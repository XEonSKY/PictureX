import type { PixivBookmarksResult } from '../../../renderer/contracts'

/** 批量收藏所需的客户端能力。 */
export interface PixivBookmarksClient {
    /**
     * 收藏或取消收藏作品。
     *
     * @param illustId 插画 ID
     * @param bookmarked 目标状态
     * @param restrict 收藏可见性
     * @returns 写入后的收藏状态
     */
    setBookmark(
        illustId: string,
        bookmarked: boolean,
        restrict: 'public' | 'private',
    ): Promise<unknown>
}

/** 批量收藏参数。 */
export interface SetPixivBookmarksOptions {
    /** Pixiv 客户端 */
    readonly client: PixivBookmarksClient
    /** 作品号列表，调用方已按契约去过重与限量 */
    readonly illustIds: readonly string[]
    /** 目标收藏状态 */
    readonly bookmarked: boolean
    /** 收藏可见性，统一取设置项 */
    readonly restrict: 'public' | 'private'
    /** 并发请求数，默认 3：既不打满限流，也不至于逐件等 */
    readonly concurrency?: number
}

/** 单次并发上限：上游对收藏写入有限流，超过这个数容易整批 429。 */
const MAX_CONCURRENCY = 4

/**
 * 批量写入作品收藏。
 *
 * 逐件提交并收集失败项：单件失败不影响其余作品，界面可据此只回滚失败的那几张卡。
 * 同一作品号只提交一次，顺序按调用方给出的列表。
 *
 * @param options 批量收藏参数
 * @returns 成功的作品号与失败明细
 */
export async function setPixivBookmarks(
    options: SetPixivBookmarksOptions,
): Promise<PixivBookmarksResult> {
    const ids = [...new Set(options.illustIds.filter((id) => id.length > 0))]
    const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(options.concurrency ?? 3)))
    const bookmarked: string[] = []
    const failed: PixivBookmarksResult['failed'] = []
    let next = 0
    /**
     * 取下一个待处理下标。
     *
     * @returns 下标；没有剩余时返回 -1
     */
    function take(): number {
        const index = next
        next += 1
        return index < ids.length ? index : -1
    }
    /**
     * 单个并发工作单元：循环领取作品号直到队列耗尽。
     *
     * @returns 无
     */
    async function worker(): Promise<void> {
        for (;;) {
            const index = take()
            if (index < 0) {
                return
            }
            const illustId = ids[index] as string
            try {
                await options.client.setBookmark(illustId, options.bookmarked, options.restrict)
                bookmarked.push(illustId)
            } catch (error) {
                failed.push({
                    illustId,
                    message: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, () => worker()))
    // 结果按输入顺序回传，界面据此稳定地标记成功项。
    const order = new Map(ids.map((id, index) => [id, index]))
    bookmarked.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0))
    failed.sort((left, right) => (order.get(left.illustId) ?? 0) - (order.get(right.illustId) ?? 0))
    return { bookmarked, failed }
}
