import { describe, expect, it } from 'vitest'
import {
    orderPixivMasonryTiles,
    visiblePixivMasonryTiles,
} from '../../../../../src/renderer/pixiv/lib/pixiv-virtual/masonry-window'

/** 构造一张瀑布流瓦片。 */
function tile(
    index: number,
    y: number,
    height: number,
): {
    index: number
    y: number
    height: number
} {
    return { index, y, height }
}

describe('Pixiv 瀑布流瓦片可见性', () => {
    it('按 y 升序排序且不修改入参', () => {
        const input = [tile(2, 500, 100), tile(0, 0, 200), tile(1, 220, 80)]
        const ordered = orderPixivMasonryTiles(input)
        expect(ordered.map((item) => item.index)).toEqual([0, 1, 2])
        expect(input.map((item) => item.index)).toEqual([2, 0, 1])
    })

    it('只保留与纵向区间相交的瓦片', () => {
        const tiles = [tile(0, 0, 100), tile(1, 200, 100), tile(2, 500, 100), tile(3, 900, 100)]
        const visible = visiblePixivMasonryTiles(tiles, 250, 300, 0)
        expect(visible.map((item) => item.index)).toEqual([1, 2])
    })

    it('跨过视口顶部的长图仍会被渲染', () => {
        const tiles = [tile(0, 0, 400), tile(1, 600, 100)]
        const visible = visiblePixivMasonryTiles(tiles, 250, 300, 0)
        expect(visible.map((item) => item.index)).toEqual([0])
    })

    it('overscan 扩大上下缓冲，空列表返回空数组', () => {
        const tiles = [tile(0, 0, 100), tile(1, 200, 100), tile(2, 500, 100)]
        const visible = visiblePixivMasonryTiles(tiles, 250, 300, 200)
        expect(visible.map((item) => item.index)).toEqual([0, 1, 2])
        expect(visiblePixivMasonryTiles([], 0, 600, 600)).toEqual([])
    })

    it('非法滚动与视口参数按 0 处理', () => {
        const tiles = [tile(0, 0, 100)]
        expect(visiblePixivMasonryTiles(tiles, Number.NaN, Number.NaN, Number.NaN)).toHaveLength(1)
    })
})
