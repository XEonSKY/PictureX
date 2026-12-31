import { describe, expect, it } from 'vitest'
import type { PixivCardItem } from '../../../../src/renderer/pixiv/components/pixiv-card'
import { cardAsAsset } from '../../../../src/renderer/pixiv/components/pixiv-card'
import { orderSeriesWorks } from '../../../../src/renderer/pixiv/components/pixiv-series-order'
import {
    buildMasonryGeometry,
    masonryVisibleTiles,
    resolveMasonryMetrics,
} from '../../../../src/renderer/util/asset-grid/masonry-geometry'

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
        localAlbumId: null,
        localSeq: null,
        remoteUrl: null,
        xRestrict: 0,
        coverAspect: aspect,
        localState: 'online',
    }
}

/** 760px 视口 + 16px 页边距下的三列瀑布流。 */
function metrics() {
    return resolveMasonryMetrics({ viewportWidth: 760, gutter: 16 })
}

describe('Pixiv 瀑布流走共享资产几何', () => {
    it('按封面真实比例落位：竖图比横图高，列宽一致', () => {
        const geometry = buildMasonryGeometry(
            [
                cardAsAsset(card('1', 0.5), 0),
                cardAsAsset(card('2', 2), 1),
                cardAsAsset(card('3', 1), 2),
            ],
            metrics(),
            16,
        )
        const portrait = geometry.tiles[0]
        const landscape = geometry.tiles[1]
        const square = geometry.tiles[2]
        expect(portrait?.height).toBeGreaterThan(square?.height ?? 0)
        expect(square?.height).toBeGreaterThan(landscape?.height ?? 0)
        expect(portrait?.width).toBe(metrics().columnWidth)
    })

    it('比例缺失时回落到 3:4，不会静默变成等高网格', () => {
        const geometry = buildMasonryGeometry([cardAsAsset(card('1', null), 0)], metrics(), 16)
        const tile = geometry.tiles[0]
        expect(tile?.height).toBe(Math.round((metrics().columnWidth * 1000) / 750))
    })

    it('1×1 尺寸占位按 3:4 回落，不再排成等宽方块', () => {
        const placeholder = cardAsAsset(card('1', null), 0)
        placeholder.width = 1
        placeholder.height = 1
        const geometry = buildMasonryGeometry([placeholder], metrics(), 16)
        const tile = geometry.tiles[0]
        expect(tile?.height).toBe(Math.round((metrics().columnWidth * 1000) / 750))
        expect(tile?.height).not.toBe(tile?.width)
    })

    it('一万条作品仍只裁剪出视口附近的瓦片', () => {
        const items = Array.from({ length: 10_000 }, (_, index) =>
            cardAsAsset(card(String(index), 0.75), index),
        )
        const geometry = buildMasonryGeometry(items, metrics(), 16)
        const visible = masonryVisibleTiles(geometry.orderedTiles, 2400, 800, 240, true)
        expect(visible.length).toBeGreaterThan(0)
        expect(visible.length).toBeLessThan(80)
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
