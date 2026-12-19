import { describe, expect, it } from 'vitest'
import {
    pixivAuthorGridMetrics,
    pixivTagGridMetrics,
    resolvePixivFixedGridColumns,
    resolvePixivFixedGridSeekTarget,
    resolvePixivFixedGridWindow,
    resolvePixivPagedGridWindow,
} from '../../../../../src/renderer/pixiv/lib/pixiv-virtual/grid-window'
import {
    pixivWorkListRowHeight,
    resolvePixivWorkCardRowHeight,
} from '../../../../../src/renderer/pixiv/lib/pixiv-virtual/work-grid-window'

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
        expect(resolvePixivWorkCardRowHeight(160)).toBe(160)
        expect(resolvePixivWorkCardRowHeight(Number.NaN)).toBe(0)
        expect(pixivWorkListRowHeight).toBeGreaterThan(0)
    })
})

describe('Pixiv 分页固定行高网格占位窗口', () => {
    const base = {
        scrollTop: 0,
        viewportHeight: 600,
        count: 60,
        total: 1000,
        startIndex: 0,
        columns: 5,
        rowHeight: 220,
        gap: 12,
        overscanRows: 2,
    }

    it('完整高度按 total 展开，底部占位覆盖未加载的 940 条', () => {
        const window = resolvePixivPagedGridWindow(base)
        expect(window.totalRows).toBe(200)
        expect(window.startRow).toBe(0)
        expect(window.endRow).toBe(12)
        expect(window.startIndex).toBe(0)
        expect(window.endIndex).toBe(60)
        expect(window.paddingTop).toBe(0)
        // 940 条未加载作者 = 188 行 × 行距 232。
        expect(window.paddingBottom).toBe(188 * 232)
        expect(window.contentHeight).toBe(200 * 232 - 12)
        expect(window.paddingTop + 12 * 232 - 12 + window.paddingBottom).toBe(window.contentHeight)
    })

    it('startIndex 把已加载窗口放到完整列表中段，上下占位仍拼回完整高度', () => {
        const window = resolvePixivPagedGridWindow({
            ...base,
            startIndex: 480,
            scrollTop: 96 * 232,
        })
        expect(window.startRow).toBe(96)
        expect(window.endRow).toBe(108)
        expect(window.paddingTop).toBe(96 * 232)
        expect(window.paddingBottom).toBe(92 * 232)
        expect(window.startIndex).toBe(0)
        expect(window.endIndex).toBe(60)
        expect(window.visibleStartIndex).toBe(470)
        expect(window.visibleEndIndex).toBe(505)
    })

    it('换页只改变占位分布，滚动条总长度不变', () => {
        const top = resolvePixivPagedGridWindow(base)
        const middle = resolvePixivPagedGridWindow({ ...base, startIndex: 480 })
        const tail = resolvePixivPagedGridWindow({ ...base, startIndex: 940, count: 60 })
        expect(middle.contentHeight).toBe(top.contentHeight)
        expect(tail.contentHeight).toBe(top.contentHeight)
        expect(tail.paddingBottom).toBe(0)
    })

    it('总数小于已加载条数时按已加载条数展开，不产生负占位', () => {
        const window = resolvePixivPagedGridWindow({ ...base, total: 10 })
        expect(window.totalRows).toBe(12)
        expect(window.paddingTop).toBe(0)
        expect(window.paddingBottom).toBe(0)
        expect(window.endIndex).toBe(60)
    })
})

describe('Pixiv 分页固定网格窗口请求', () => {
    const base = {
        visibleStartIndex: 0,
        visibleEndIndex: 25,
        startIndex: 0,
        count: 60,
        total: 1000,
    }

    it('可见区在已加载窗口内时不请求', () => {
        expect(resolvePixivFixedGridSeekTarget(base)).toBeNull()
        expect(
            resolvePixivFixedGridSeekTarget({
                ...base,
                visibleStartIndex: 40,
                visibleEndIndex: 60,
            }),
        ).toBeNull()
    })

    it('滚到窗口末尾时给出相邻标记，页面可继续用游标追加', () => {
        expect(
            resolvePixivFixedGridSeekTarget({
                ...base,
                visibleStartIndex: 50,
                visibleEndIndex: 80,
            }),
        ).toEqual({ targetIndex: 60, adjacent: true })
    })

    it('远距离跳转返回目标下标，用于按 offset 替换窗口', () => {
        expect(
            resolvePixivFixedGridSeekTarget({
                ...base,
                visibleStartIndex: 500,
                visibleEndIndex: 520,
            }),
        ).toEqual({ targetIndex: 500, adjacent: false })
    })

    it('从中段向前回滚同样返回目标下标', () => {
        expect(
            resolvePixivFixedGridSeekTarget({
                ...base,
                startIndex: 480,
                visibleStartIndex: 400,
                visibleEndIndex: 420,
            }),
        ).toEqual({ targetIndex: 400, adjacent: false })
    })

    it('全部加载完成或空列表不请求', () => {
        expect(
            resolvePixivFixedGridSeekTarget({
                ...base,
                count: 1000,
                visibleStartIndex: 900,
                visibleEndIndex: 1000,
            }),
        ).toBeNull()
        expect(resolvePixivFixedGridSeekTarget({ ...base, count: 0, total: 0 })).toBeNull()
    })
})
