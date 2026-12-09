import { describe, expect, it } from 'vitest'
import type { PixivCardItem } from '../../../../src/renderer/components/pixiv/pixiv-card'
import {
    buildPixivMasonry,
    orderSeriesWorks,
    resolvePixivGridMetrics,
    resolvePixivMasonryMetrics,
} from '../../../../src/renderer/components/pixiv/pixiv-masonry'

/**
 * 构造卡片。
 *
 * @param id 作品号
 * @param aspect 封面宽高比
 * @returns 卡片数据
 */
function card(id: string, aspect: number | null): PixivCardItem {
    return {
        illustId: id,
        title: `作品 ${id}`,
        userName: '画师',
        pageCount: 1,
        tags: [],
        isUgoira: false,
        missing: false,
        localPages: 0,
        bookmarked: false,
        coverUrl: null,
        remoteUrl: null,
        xRestrict: 0,
        coverAspect: aspect,
    }
}

describe('Pixiv 瀑布流几何', () => {
    it('按容器宽度换算列数与列宽，并夹在 1–8 列', () => {
        expect(resolvePixivMasonryMetrics(0).columns).toBe(1)
        expect(resolvePixivMasonryMetrics(359).columns).toBe(2)
        expect(resolvePixivMasonryMetrics(359).columnWidth).toBe(173)
        // 容器足够宽时不再无限加列：最多 8 列，剩余空间分给列宽。
        expect(resolvePixivMasonryMetrics(4000).columns).toBe(8)
        expect(resolvePixivMasonryMetrics(4000).columnWidth).toBe(489)
    })

    it('按真实宽高比落位：竖图比横图高，追加新页不改变已有坐标', () => {
        const metrics = resolvePixivMasonryMetrics(360)
        const items = [card('1', 1 / 2), card('2', 2), card('3', 0.75)]
        const first = buildPixivMasonry(items, metrics)
        expect(first.tiles).toHaveLength(3)
        const portrait = first.tiles[0]
        const landscape = first.tiles[1]
        expect(portrait?.height).toBeGreaterThan(landscape?.height ?? 0)
        expect(portrait?.width).toBe(metrics.columnWidth)

        const appended = buildPixivMasonry([...items, card('4', 1)], metrics)
        for (let index = 0; index < first.tiles.length; index += 1) {
            expect(appended.tiles[index]?.x).toBe(first.tiles[index]?.x)
            expect(appended.tiles[index]?.y).toBe(first.tiles[index]?.y)
            expect(appended.tiles[index]?.height).toBe(first.tiles[index]?.height)
        }
    })

    it('几何参数可注入：最小列宽、间距、圆角与最大列数都跟着调用方走', () => {
        const metrics = resolvePixivMasonryMetrics(420, {
            minColumnWidth: 200,
            gap: 16,
            radius: 12,
            maxColumns: 3,
        })
        expect(metrics.columns).toBe(2)
        expect(metrics.columnWidth).toBe(202)
        expect(metrics.gap).toBe(16)
        expect(metrics.radius).toBe(12)

        const capped = resolvePixivMasonryMetrics(4000, { maxColumns: 3 })
        expect(capped.columns).toBe(3)
    })

    it('作品卡矩阵复用矩阵几何：列数由目标边长反推，圆角按内容卡 16', () => {
        const narrow = resolvePixivGridMetrics(360)
        expect(narrow.columns).toBe(2)
        expect(narrow.radius).toBe(16)
        expect(narrow.gap).toBeLessThanOrEqual(8)

        const wide = resolvePixivGridMetrics(1200)
        expect(wide.columns).toBeGreaterThan(narrow.columns)
        expect(wide.tile).toBeLessThan(1200)
    })

    it('比例缺失时回落到 3:4，极端比例被夹紧', () => {
        const metrics = resolvePixivMasonryMetrics(360)
        const fallback = buildPixivMasonry([card('1', null)], metrics).tiles[0]
        expect(fallback?.height).toBe(Math.round(metrics.columnWidth / 0.75))

        const extreme = buildPixivMasonry([card('1', 0.01)], metrics).tiles[0]
        expect(extreme?.height).toBe(Math.round(metrics.columnWidth / 0.5))

        const wide = buildPixivMasonry([card('1', 99)], metrics).tiles[0]
        expect(wide?.height).toBe(Math.round(metrics.columnWidth / 2.2))
    })
})

describe('Pixiv 系列排序', () => {
    /** 构造带系列序号的作品。 */
    function entry(
        id: string,
        order: number | null,
    ): { id: string; series: { order: number } | null } {
        return { id, series: order === null ? null : { order } }
    }

    it('按系列序号升序排列，缺失系列信息的排在最后', () => {
        const sorted = orderSeriesWorks([
            entry('c', 3),
            entry('none', null),
            entry('a', 1),
            entry('b', 2),
        ])
        expect(sorted.map((item) => item.id)).toEqual(['a', 'b', 'c', 'none'])
    })

    it('序号相同的保持输入顺序，且不修改原数组', () => {
        const input = [entry('first', 2), entry('second', 2), entry('third', 1)]
        const sorted = orderSeriesWorks(input)
        expect(sorted.map((item) => item.id)).toEqual(['third', 'first', 'second'])
        expect(input.map((item) => item.id)).toEqual(['first', 'second', 'third'])
    })
})
