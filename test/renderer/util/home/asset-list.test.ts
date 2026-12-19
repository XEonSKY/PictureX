import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import {
    nextAssetPageItems,
    nextAssetTotal,
    selectionSeqs,
    toggleTagId,
} from '../../../../src/renderer/util/home/asset-list.ts'

/**
 * 构造测试资产。
 *
 * @param seq 序号
 * @returns 资产摘要
 */
function asset(seq: number): AssetSummary {
    return {
        id: 'a' + String(seq),
        albumId: 'aaaaaaaaaaaa',
        seq,
        filename: seq + '.jpg',
    } as AssetSummary
}

describe('nextAssetPageItems', () => {
    it('追加分页拼在已加载列表后', () => {
        const merged = nextAssetPageItems([asset(1), asset(2)], [asset(3)], true, false)
        expect(merged.map((item) => item.seq)).toEqual([1, 2, 3])
    })

    it('首次加载与语义检索都替换列表', () => {
        expect(
            nextAssetPageItems([asset(1)], [asset(2)], false, false).map((item) => item.seq),
        ).toEqual([2])
        expect(
            nextAssetPageItems([asset(1)], [asset(2)], true, true).map((item) => item.seq),
        ).toEqual([2])
    })
})

describe('nextAssetTotal', () => {
    it('优先用接口总数，语义检索按本次条数', () => {
        expect(nextAssetTotal(10, 42, 3, false)).toBe(42)
        expect(nextAssetTotal(10, null, 3, true)).toBe(3)
    })

    it('普通翻页保留已知总数，未知时退回本页条数', () => {
        expect(nextAssetTotal(10, undefined, 3, false)).toBe(10)
        expect(nextAssetTotal(null, undefined, 3, false)).toBe(3)
    })
})

describe('toggleTagId', () => {
    it('未选中的标签追加到末尾，已选中的移除且保留顺序', () => {
        expect(toggleTagId(['a', 'b'], 'c')).toEqual(['a', 'b', 'c'])
        expect(toggleTagId(['a', 'b', 'c'], 'b')).toEqual(['a', 'c'])
    })
})

describe('selectionSeqs', () => {
    it('按候选列表取序号，忽略不在列表里的 ID', () => {
        const seqs = selectionSeqs([asset(1), asset(2), asset(3)], ['a3', 'missing', 'a1'])
        expect(seqs).toEqual([1, 3])
    })
})
