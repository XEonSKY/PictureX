import { describe, expect, it } from 'vitest'
import type { PixivWorkSummary } from '../../../../src/renderer/contracts'
import {
    mergeHomeCounts,
    mergeHomeRecent,
    type HomeCounts,
} from '../../../../src/renderer/pixiv/lib/pixiv-home-sections'

/**
 * 构造测试作品。
 *
 * @param illustId 作品 ID
 * @param title 标题
 * @returns 作品摘要
 */
function work(illustId: string, title = illustId): PixivWorkSummary {
    return { illustId, title } as PixivWorkSummary
}

describe('mergeHomeCounts', () => {
    it('只覆盖本次读到的字段，慢请求回填不会把已有数字清零', () => {
        const current: HomeCounts = { works: 10, authors: 4, tags: 7 }
        const merged = mergeHomeCounts(current, { authors: 5 })
        expect(merged).toEqual({ works: 10, authors: 5, tags: 7 })
        expect(current).toEqual({ works: 10, authors: 4, tags: 7 })
    })

    it('允许逐段补齐尚未读到的计数', () => {
        const merged = mergeHomeCounts({ works: null, authors: null, tags: null }, { works: 3 })
        expect(merged).toEqual({ works: 3, authors: null, tags: null })
    })
})

describe('mergeHomeRecent', () => {
    it('首屏整表替换并按上限截断', () => {
        const merged = mergeHomeRecent([work('old')], [work('a'), work('b'), work('c')], {
            incremental: false,
            limit: 2,
        })
        expect(merged.map((item) => item.illustId)).toEqual(['a', 'b'])
    })

    it('增量合并时新作品插到头部，已存在作品原位更新', () => {
        const merged = mergeHomeRecent(
            [work('a', '旧标题'), work('b')],
            [work('c'), work('a', '新标题')],
            {
                incremental: true,
                limit: 3,
            },
        )
        expect(merged.map((item) => item.illustId)).toEqual(['c', 'a', 'b'])
        expect(merged[1]?.title).toBe('新标题')
    })

    it('增量合并按上限截断，保留头部最新作品', () => {
        const merged = mergeHomeRecent([work('a'), work('b')], [work('c')], {
            incremental: true,
            limit: 2,
        })
        expect(merged.map((item) => item.illustId)).toEqual(['c', 'a'])
    })
})
