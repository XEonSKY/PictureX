import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import {
    mergeIncrementalItems,
    mergePixivPages,
} from '../../../../src/renderer/pixiv/lib/pixiv-merge'

/**
 * 构造测试资产。
 *
 * @param seq 序号
 * @param filename 文件名
 * @returns 资产摘要
 */
function asset(seq: number, filename: string): AssetSummary {
    return { id: 'a' + String(seq), albumId: 'aaaaaaaaaaaa', seq, filename } as AssetSummary
}

describe('mergePixivPages', () => {
    it('同一作品的多页合并到首张，普通文件保持原样', () => {
        const merged = mergePixivPages([
            asset(1, '12345678_p0.jpg'),
            asset(2, 'cover.jpg'),
            asset(3, '12345678_p1.jpg'),
            asset(4, '12345678_p2.jpg'),
        ])
        expect(merged.map((item) => item.seq)).toEqual([1, 2])
        expect(merged[0]?.pageCount).toBe(3)
        expect(merged[0]?.pageAssets?.map((item) => item.seq)).toEqual([1, 3, 4])
        expect(merged[1]?.pageCount).toBeUndefined()
    })

    it('单页 Pixiv 不挂合并字段', () => {
        const merged = mergePixivPages([asset(1, '87654321_p0.jpg')])
        expect(merged[0]?.pageCount).toBeUndefined()
        expect(merged[0]?.pageAssets).toBeUndefined()
    })
})

describe('mergeIncrementalItems', () => {
    /** 测试列表项。 */
    interface Item {
        /** 唯一键 */
        id: string
        /** 可更新字段 */
        title: string
    }

    it('新条目插到头部，已有条目原位更新', () => {
        const current: Item[] = [
            { id: 'b', title: '旧标题 B' },
            { id: 'c', title: 'C' },
        ]
        const incoming: Item[] = [
            { id: 'a', title: 'A' },
            { id: 'b', title: '新标题 B' },
        ]
        expect(
            mergeIncrementalItems(current, incoming, { keyOf: (item) => item.id }).map(
                (item) => item.title,
            ),
        ).toEqual(['A', '新标题 B', 'C'])
    })

    it('选择尾部时把新条目追加到末尾', () => {
        const current: Item[] = [{ id: 'a', title: 'A' }]
        const incoming: Item[] = [
            { id: 'a', title: 'A2' },
            { id: 'b', title: 'B' },
        ]
        expect(
            mergeIncrementalItems(current, incoming, {
                keyOf: (item) => item.id,
                position: 'tail',
            }).map((item) => item.id),
        ).toEqual(['a', 'b'])
    })

    it('同一页里的重复键只保留第一次出现', () => {
        const merged = mergeIncrementalItems<Item>(
            [],
            [
                { id: 'a', title: '第一次' },
                { id: 'a', title: '第二次' },
            ],
            { keyOf: (item) => item.id },
        )
        expect(merged).toEqual([{ id: 'a', title: '第一次' }])
    })

    it('给出上限时按上限截断', () => {
        const current: Item[] = [
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
        ]
        const incoming: Item[] = [{ id: 'a', title: 'A' }]
        expect(
            mergeIncrementalItems(current, incoming, {
                keyOf: (item) => item.id,
                limit: 2,
            }).map((item) => item.id),
        ).toEqual(['a', 'b'])
    })
})
