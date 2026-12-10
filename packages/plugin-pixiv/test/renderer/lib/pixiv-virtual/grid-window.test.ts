import { describe, expect, it } from 'vitest'
import {
    pixivAuthorGridMetrics,
    pixivTagGridMetrics,
    resolvePixivFixedGridColumns,
    resolvePixivFixedGridWindow,
} from '../../../../src/renderer/lib/pixiv-virtual/grid-window'
import {
    pixivWorkListRowHeight,
    resolvePixivWorkCardRowHeight,
} from '../../../../src/renderer/lib/pixiv-virtual/work-grid-window'

describe('Pixiv 固定行高网格列数', () => {
    it('与 CSS minmax 的 auto-fill 语义一致', () => {
        expect(resolvePixivFixedGridColumns(0, pixivAuthorGridMetrics)).toBe(1)
        expect(resolvePixivFixedGridColumns(180, pixivAuthorGridMetrics)).toBe(1)
        // (371 + 12) / (180 + 12) = 1.99，仍是一列。
        expect(resolvePixivFixedGridColumns(371, pixivAuthorGridMetrics)).toBe(1)
        expect(resolvePixivFixedGridColumns(372, pixivAuthorGridMetrics)).toBe(2)
    })

    it('标签网格的最小列宽是 160', () => {
        expect(resolvePixivFixedGridColumns(331, pixivTagGridMetrics)).toBe(1)
        expect(resolvePixivFixedGridColumns(332, pixivTagGridMetrics)).toBe(2)
    })

    it('非法宽度与最小列宽回落到至少一列', () => {
        expect(resolvePixivFixedGridColumns(Number.NaN, pixivAuthorGridMetrics)).toBe(1)
        expect(resolvePixivFixedGridColumns(1000, { minColumnWidth: 0, gap: 12 })).toBeGreaterThan(
            0,
        )
    })
})

describe('Pixiv 固定行高网格可见窗口', () => {
    const base = {
        count: 100,
        columns: 5,
        rowHeight: 220,
        gap: 12,
        overscanRows: 2,
        viewportHeight: 600,
    }

    it('从顶部开始渲染首屏与 overscan 行', () => {
        const window = resolvePixivFixedGridWindow({ ...base, scrollTop: 0 })
        expect(window.totalRows).toBe(20)
        expect(window.startRow).toBe(0)
        expect(window.endRow).toBe(5)
        expect(window.startIndex).toBe(0)
        expect(window.endIndex).toBe(25)
        expect(window.paddingTop).toBe(0)
        expect(window.paddingBottom).toBe((20 - 5) * 232)
        expect(window.contentHeight).toBe(20 * 232 - 12)
    })

    it('中部滚动只渲染可见行，上下占位拼回完整高度', () => {
        const window = resolvePixivFixedGridWindow({ ...base, scrollTop: 1000 })
        expect(window.startRow).toBe(2)
        expect(window.endRow).toBe(9)
        expect(window.startIndex).toBe(10)
        expect(window.endIndex).toBe(45)
        expect(window.paddingTop).toBe(2 * 232)
        expect(window.paddingBottom).toBe((20 - 9) * 232)

        const renderedRows = window.endRow - window.startRow
        const renderedHeight = renderedRows * 220 + (renderedRows - 1) * 12
        expect(window.paddingTop + renderedHeight + window.paddingBottom).toBe(window.contentHeight)
    })

    it('滚过末尾时收敛到零高度，不产生负占位', () => {
        const window = resolvePixivFixedGridWindow({ ...base, scrollTop: 100_000 })
        expect(window.startRow).toBe(20)
        expect(window.endRow).toBe(20)
        expect(window.startIndex).toBe(100)
        expect(window.endIndex).toBe(100)
        expect(window.paddingBottom).toBe(0)
        expect(window.contentHeight).toBe(20 * 232 - 12)
    })

    it('空列表与非法度量不产生负值', () => {
        const window = resolvePixivFixedGridWindow({
            scrollTop: Number.NaN,
            viewportHeight: Number.NaN,
            count: 0,
            columns: 0,
            rowHeight: 0,
            gap: 0,
            overscanRows: Number.NaN,
        })
        expect(window).toMatchObject({
            startRow: 0,
            endRow: 0,
            startIndex: 0,
            endIndex: 0,
            paddingTop: 0,
            paddingBottom: 0,
            totalRows: 0,
            contentHeight: 0,
        })
    })
})

describe('Pixiv 作品行高估算', () => {
    it('矩阵行高按封面 3:4 加文字区换算', () => {
        expect(resolvePixivWorkCardRowHeight(160)).toBe(Math.ceil(160 * (4 / 3) + 112))
        expect(resolvePixivWorkCardRowHeight(Number.NaN)).toBe(112)
        expect(pixivWorkListRowHeight).toBeGreaterThan(0)
    })
})
