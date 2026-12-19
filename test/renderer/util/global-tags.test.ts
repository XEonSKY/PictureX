import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GlobalTag, TagPage } from '../../../src/renderer/contracts'

const { listGlobalTags } = vi.hoisted(() => ({ listGlobalTags: vi.fn() }))
vi.mock('../../../src/renderer/util/engine', () => ({ listGlobalTags }))

/**
 * 构造标签分页结果。
 *
 * @param ids 本页标签 ID
 * @param nextCursor 下一页游标
 * @returns 标签分页
 */
function page(ids: string[], nextCursor: string | null = null): TagPage {
    return {
        items: ids.map((id) => ({ id, name: id, displayName: id, assetCount: 1 })) as GlobalTag[],
        total: 1200,
        nextCursor,
    } as unknown as TagPage
}

beforeEach(() => {
    vi.resetModules()
    listGlobalTags.mockReset()
})

describe('全局标签缓存', () => {
    it('首屏一次取 512 条，并记录总数与下一页游标', async () => {
        listGlobalTags.mockResolvedValue(page(['a', 'b'], 'cursor-1'))
        const cache = await import('../../../src/renderer/util/global-tags.ts')

        await cache.ensureGlobalTags()

        expect(listGlobalTags).toHaveBeenCalledWith({ limit: 512 })
        const snapshot = cache.useGlobalTagPage()
        expect(snapshot.loaded()).toBe(true)
        expect(snapshot.items.value).toHaveLength(2)
        expect(snapshot.total.value).toBe(1200)
        expect(snapshot.nextCursor.value).toBe('cursor-1')
    })

    it('已加载后不再重复请求，失效后重新拉取', async () => {
        listGlobalTags.mockResolvedValue(page(['a']))
        const cache = await import('../../../src/renderer/util/global-tags.ts')

        await cache.ensureGlobalTags()
        await cache.ensureGlobalTags()
        expect(listGlobalTags).toHaveBeenCalledTimes(1)

        cache.invalidateGlobalTags()
        expect(cache.useGlobalTagPage().loaded()).toBe(false)
        await cache.ensureGlobalTags()
        expect(listGlobalTags).toHaveBeenCalledTimes(2)
    })
})
