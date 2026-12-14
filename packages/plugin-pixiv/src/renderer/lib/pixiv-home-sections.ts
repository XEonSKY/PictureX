import type { PixivWorkSummary } from '@picturex/contracts'
import { mergeIncrementalItems } from './pixiv-merge'

/** 首页分段计数；null 表示该计数尚未读到。 */
export interface HomeCounts {
    /** 作品总数 */
    works: number | null
    /** 画师总数 */
    authors: number | null
    /** 标签总数 */
    tags: number | null
}

/** 首页最近作品合并选项。 */
export interface MergeHomeRecentOptions {
    /** 为 true 时把新作品插到头部并原位更新；否则整表替换 */
    incremental: boolean
    /** 合并后保留的最大条数，默认 12 */
    limit?: number
}

/**
 * 把一次分段读取到的计数合并进当前值。
 *
 * 各段请求独立到达，只覆盖本次真正读到的字段；慢请求回填时不会把已经显示的数字清零。
 *
 * @param current 当前计数
 * @param patch 本次读到的计数
 * @returns 合并后的新计数对象
 */
export function mergeHomeCounts(current: HomeCounts, patch: Partial<HomeCounts>): HomeCounts {
    return {
        works: patch.works ?? current.works,
        authors: patch.authors ?? current.authors,
        tags: patch.tags ?? current.tags,
    }
}

/**
 * 合并首页最近作品。
 *
 * 首屏整表替换；数据变化时走增量合并，已存在作品原位更新、新作品插到头部，
 * 避免整表重建导致缩略图闪烁与滚动位置跳动。
 *
 * @param current 当前展示的作品
 * @param incoming 本次读取的作品
 * @param options 是否增量合并与保留条数
 * @returns 合并后的作品列表
 */
export function mergeHomeRecent(
    current: readonly PixivWorkSummary[],
    incoming: readonly PixivWorkSummary[],
    options: MergeHomeRecentOptions,
): PixivWorkSummary[] {
    const limit = options.limit ?? 12
    const next = options.incremental
        ? mergeIncrementalItems(current, incoming, {
              keyOf: (work) => work.illustId,
              limit,
          })
        : [...incoming]
    return next.slice(0, limit)
}
