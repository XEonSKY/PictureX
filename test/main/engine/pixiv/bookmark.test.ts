/**
 * Pixiv 批量收藏：逐件写入、部分失败与顺序稳定。
 */
import { describe, expect, it } from 'vitest'
import {
    setPixivBookmarks,
    type PixivBookmarksClient,
} from '../../../../src/main/domain/pixiv/bookmark.ts'

describe('Pixiv 批量收藏', () => {
    it('逐件写入并按输入顺序返回，重复作品号只提交一次', async () => {
        const calls: { illustId: string; bookmarked: boolean; restrict: string }[] = []
        const client: PixivBookmarksClient = {
            async setBookmark(illustId, bookmarked, restrict): Promise<unknown> {
                calls.push({ illustId, bookmarked, restrict })
                return { bookmarked, restrict }
            },
        }

        const result = await setPixivBookmarks({
            client,
            illustIds: ['301', '302', '301', '303'],
            bookmarked: true,
            restrict: 'private',
        })

        expect(calls.map((call) => call.illustId).sort()).toEqual(['301', '302', '303'])
        expect(calls.every((call) => call.bookmarked && call.restrict === 'private')).toBe(true)
        expect(result.bookmarked).toEqual(['301', '302', '303'])
        expect(result.failed).toEqual([])
    })

    it('单件失败不中断整批，失败项带上游原因', async () => {
        const client: PixivBookmarksClient = {
            async setBookmark(illustId): Promise<unknown> {
                if (illustId === '302') {
                    throw new Error('限流')
                }
                return null
            },
        }

        const result = await setPixivBookmarks({
            client,
            illustIds: ['301', '302', '303'],
            bookmarked: false,
            restrict: 'public',
        })

        expect(result.bookmarked).toEqual(['301', '303'])
        expect(result.failed).toEqual([{ illustId: '302', message: '限流' }])
    })
})
