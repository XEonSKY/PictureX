import { describe, expect, it } from 'vitest'
import type { AssetPage, AssetSummary } from '../../../src/renderer/contracts'
import {
    isSameLoad,
    libraryFilterKey,
    mergeAssetPage,
    normalizeLibraryFilter,
    normalizeLibrarySearch,
    reconcileTotal,
    replaceAssetPage,
} from '../../../src/renderer/util/library-feed.ts'

/**
 * 构造测试用资产摘要。
 * @param id 资产 ID
 * @returns 资产摘要
 */
function asset(id: string): AssetSummary {
    return {
        id,
        albumId: 'aaaaaaaaaaaa',
        seq: 1,
        filename: id,
        kind: 'image',
    } as unknown as AssetSummary
}

describe('library-feed 筛选归一化', () => {
    it('去掉关键词空格并截断到契约上限', () => {
        expect(normalizeLibrarySearch('  原神  ')).toBe('原神')
        expect(normalizeLibrarySearch('   ')).toBe('')
        expect(normalizeLibrarySearch('x'.repeat(300))).toHaveLength(200)
    })

    it('空关键词与纯空白生成同一个 key', () => {
        const a = normalizeLibraryFilter({ search: '', favorite: false, tagIds: [] })
        const b = normalizeLibraryFilter({ search: '   ', favorite: false, tagIds: [' '] })
        expect(libraryFilterKey(a)).toBe(libraryFilterKey(b))
    })

    it('关键词含竖线时不会与其它组合撞 key', () => {
        const a = normalizeLibraryFilter({ search: 'a', favorite: false, tagIds: ['b'] })
        const b = normalizeLibraryFilter({ search: 'a|f:0|t:b', favorite: false, tagIds: [] })
        expect(libraryFilterKey(a)).not.toBe(libraryFilterKey(b))
    })
})

describe('library-feed 分页合并', () => {
    it('追加页丢弃与已有列表重复的资产', () => {
        const merged = mergeAssetPage([asset('1'), asset('2')], [asset('2'), asset('3')])
        expect(merged.map((item) => item.id)).toEqual(['1', '2', '3'])
    })

    it('同一页内部重复也去重', () => {
        const merged = mergeAssetPage([], [asset('1'), asset('1')])
        expect(merged.map((item) => item.id)).toEqual(['1'])
    })

    it('刷新页复用旧对象，避免整屏缩略图重载', () => {
        const previous = asset('1')
        const replaced = replaceAssetPage([previous], [asset('1'), asset('2')])
        expect(replaced[0]).toBe(previous)
        expect(replaced.map((item) => item.id)).toEqual(['1', '2'])
    })

    it('total 不小于已加载数量', () => {
        expect(reconcileTotal({ items: [], nextCursor: null, total: 0 }, 200, null)).toBe(200)
        // total 落后于已加载量时向上修正，否则滚动条覆盖不到最后一行。
        expect(reconcileTotal({ items: [], nextCursor: null, total: 900 }, 1000, 900)).toBe(1000)
        // 续页缺 total 时沿用当前值，滚动条不缩水。
        expect(
            reconcileTotal({ items: [], nextCursor: null } as unknown as AssetPage, 400, 1000),
        ).toBe(1000)
    })
})

describe('library-feed 请求有效性', () => {
    it('条件或游标变化后旧请求作废', () => {
        expect(isSameLoad('k', null, 'k', null)).toBe(true)
        expect(isSameLoad('k', null, 'k2', null)).toBe(false)
        expect(isSameLoad('k', 'c1', 'k', null)).toBe(false)
    })
})
