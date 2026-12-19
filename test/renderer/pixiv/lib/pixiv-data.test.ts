import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type { PixivWorkPage, PixivWorkSummary } from '../../../../src/renderer/contracts'

const mocks = vi.hoisted(() => ({
    listPixivWorks: vi.fn(),
    setPixivBookmarks: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../src/renderer/pixiv/api/pixiv')>()
    return {
        ...actual,
        listPixivWorks: mocks.listPixivWorks,
        setPixivBookmarks: mocks.setPixivBookmarks,
    }
})

import { usePixivWorksData } from '../../../../src/renderer/pixiv/lib/pixiv-data'

/**
 * 构造测试作品。
 *
 * @param illustId 作品号
 * @returns 作品摘要
 */
function work(illustId: string): PixivWorkSummary {
    return { illustId, title: illustId } as PixivWorkSummary
}

/**
 * 构造一页作品。
 *
 * @param ids 作品号列表
 * @param nextCursor 下一页游标
 * @returns 作品分页
 */
function page(ids: string[], nextCursor: string | null = null): PixivWorkPage {
    return { items: ids.map(work), nextCursor, total: ids.length }
}

describe('usePixivWorksData 增量刷新', () => {
    it('revision 变化时把新作品插到头部，保留已加载条目与游标', async () => {
        mocks.listPixivWorks.mockResolvedValueOnce(page(['a', 'b'], 'cursor-2'))
        const revision = ref(0)
        const scope = effectScope()
        const data = scope.run(() =>
            usePixivWorksData({
                revision: () => revision.value,
                sort: () => 'updated',
                direction: () => 'desc',
            }),
        )
        expect(data).toBeDefined()
        if (!data) {
            return
        }
        await data.reload()
        expect(data.items.value.map((item) => item.illustId)).toEqual(['a', 'b'])

        mocks.listPixivWorks.mockResolvedValueOnce(page(['c', 'a'], 'cursor-3'))
        revision.value += 1
        await nextTick()
        await vi.waitFor(() => {
            expect(data.items.value.map((item) => item.illustId)).toEqual(['c', 'a', 'b'])
        })
        // 增量刷新固定从第一页取，且不覆盖已加载列表的翻页游标。
        expect(mocks.listPixivWorks).toHaveBeenLastCalledWith({
            sort: 'updated',
            direction: 'desc',
            localOnly: true,
        })
        expect(data.nextCursor.value).toBe('cursor-2')
        scope.stop()
    })
})
