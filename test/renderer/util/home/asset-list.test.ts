import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { nextAssetPageItems } from '../../../../src/renderer/util/home/asset-list'

function item(index: number): AssetSummary {
    return { id: String(index) } as AssetSummary
}

describe('nextAssetPageItems', () => {
    it('追加分页返回新数组，不原地修改已加载列表', () => {
        const current = [item(0)]
        const merged = nextAssetPageItems(current, [item(1), item(2)], true)

        expect(merged).not.toBe(current)
        expect(merged.map((entry) => entry.id)).toEqual(['0', '1', '2'])
        expect(current.map((entry) => entry.id)).toEqual(['0'])
    })

    it('首次加载直接使用本页数组', () => {
        const page = [item(1)]
        expect(nextAssetPageItems([item(0)], page, false)).toBe(page)
    })
})
