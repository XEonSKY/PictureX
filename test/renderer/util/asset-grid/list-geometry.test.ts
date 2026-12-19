import { describe, expect, it } from 'vitest'
import {
    listContentHeight,
    listRowHeight,
    listRowY,
    listVisibleRange,
} from '../../../../src/renderer/util/asset-grid/list-geometry.ts'

describe('list geometry', () => {
    it('行高固定 48，画布高度按总数计算', () => {
        expect(listRowHeight).toBe(48)
        expect(listContentHeight(100, 16)).toBe(100 * 48 + 8 + 16)
        expect(listContentHeight(0, 16)).toBe(8 + 16)
    })

    it('行偏移包含顶部留白', () => {
        expect(listRowY(0)).toBe(8)
        expect(listRowY(2)).toBe(8 + 96)
    })

    it('可见区间覆盖视口与缓冲', () => {
        const range = listVisibleRange({
            scrollTop: 0,
            viewportHeight: 480,
            overscan: 96,
            count: 1000,
        })
        expect(range.start).toBe(0)
        expect(range.end).toBe(12)
    })

    it('滚到末尾时不越界', () => {
        const range = listVisibleRange({
            scrollTop: 4800,
            viewportHeight: 480,
            overscan: 96,
            count: 100,
        })
        expect(range.end).toBe(100)
        expect(range.start).toBeGreaterThan(0)
    })
})
