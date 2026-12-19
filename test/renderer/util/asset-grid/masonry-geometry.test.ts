import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import {
    buildMasonryGeometry,
    masonryContentHeight,
    masonryVisibleTiles,
    resolveMasonryMetrics,
    shiftMasonryGeometry,
} from '../../../../src/renderer/util/asset-grid/masonry-geometry.ts'

/**
 * 构造测试用资产摘要。
 *
 * @param index 序号
 * @param width 原始宽度
 * @param height 原始高度
 * @returns 资产摘要
 */
function makeAsset(index: number, width: number, height: number): AssetSummary {
    return {
        id: `dev-album-${String(index)}`,
        albumId: 'album',
        seq: index,
        filename: `${String(index)}.png`,
        kind: 'image',
        width,
        height,
        takenAt: null,
        favorite: false,
        thumbUrl: null,
        originalUrl: null,
        previewUrl: null,
        size: 1024,
        addedAt: null,
    }
}

describe('masonry geometry', () => {
    it('列宽不小于最小列宽，列数随宽度增长', () => {
        const narrow = resolveMasonryMetrics({ viewportWidth: 600, gutter: 16 })
        const wide = resolveMasonryMetrics({ viewportWidth: 1600, gutter: 16 })
        expect(narrow.columnWidth).toBeGreaterThanOrEqual(200)
        expect(wide.columns).toBeGreaterThan(narrow.columns)
    })

    it('瓦片落入最短列且高度按比例换算', () => {
        const metrics = resolveMasonryMetrics({ viewportWidth: 1000, gutter: 16 })
        const items = [makeAsset(0, 1000, 2000), makeAsset(1, 2000, 1000), makeAsset(2, 1000, 1000)]
        const geometry = buildMasonryGeometry(items, metrics, 16)
        expect(geometry.tiles).toHaveLength(3)
        const tall = geometry.tiles[0]
        const wide = geometry.tiles[1]
        expect(tall?.height).toBeGreaterThan(wide?.height ?? 0)
        expect(geometry.loadedHeight).toBeGreaterThan(0)
    })

    it('未加载部分按平均高度估算画布高度', () => {
        const metrics = resolveMasonryMetrics({ viewportWidth: 1000, gutter: 16 })
        const items = [makeAsset(0, 1000, 1000), makeAsset(1, 1000, 1000)]
        const geometry = buildMasonryGeometry(items, metrics, 16)
        const full = masonryContentHeight({
            loadedHeight: geometry.loadedHeight,
            averageHeight: geometry.averageHeight,
            columns: metrics.columns,
            remaining: 0,
        })
        const estimated = masonryContentHeight({
            loadedHeight: geometry.loadedHeight,
            averageHeight: geometry.averageHeight,
            columns: metrics.columns,
            remaining: 200,
        })
        expect(full).toBe(geometry.loadedHeight)
        expect(estimated).toBeGreaterThan(full)
    })

    it('可见裁剪只返回视口附近的瓦片', () => {
        const metrics = resolveMasonryMetrics({ viewportWidth: 1000, gutter: 16 })
        const items = Array.from({ length: 200 }, (_, index) => makeAsset(index, 1000, 800))
        const geometry = buildMasonryGeometry(items, metrics, 16)
        const visible = masonryVisibleTiles(geometry.tiles, 0, 600, 120)
        expect(visible.length).toBeGreaterThan(0)
        expect(visible.length).toBeLessThan(items.length)
    })
    it('窗口偏移把瓦片整体下移，排序结果可直接用于可见裁剪', () => {
        const metrics = resolveMasonryMetrics({ viewportWidth: 1000, gutter: 16 })
        const items = Array.from({ length: 30 }, (_, index) => makeAsset(index, 1000, 800))
        const base = buildMasonryGeometry(items, metrics, 16)
        const shifted = buildMasonryGeometry(items, metrics, 16, 5000)
        expect(shifted.tiles[0]!.y - base.tiles[0]!.y).toBe(5000)
        expect(shifted.loadedHeight - base.loadedHeight).toBe(5000)
        expect(shifted.orderedTiles.length).toBe(shifted.tiles.length)
        for (let index = 1; index < shifted.orderedTiles.length; index += 1) {
            expect(shifted.orderedTiles[index]!.y).toBeGreaterThanOrEqual(
                shifted.orderedTiles[index - 1]!.y,
            )
        }
    })

    it('平移 base 几何与直接带偏移重算的结果逐瓦片一致', () => {
        const metrics = resolveMasonryMetrics({ viewportWidth: 1000, gutter: 16 })
        const items = Array.from({ length: 50 }, (_, index) => makeAsset(index, 800, 1000 + index))
        const base = buildMasonryGeometry(items, metrics, 16)
        const rebuilt = buildMasonryGeometry(items, metrics, 16, 3210)
        const shifted = shiftMasonryGeometry(base, 3210)
        expect(shifted.loadedHeight).toBe(rebuilt.loadedHeight)
        expect(shifted.averageHeight).toBe(rebuilt.averageHeight)
        expect(shifted.tiles).toHaveLength(rebuilt.tiles.length)
        for (let index = 0; index < rebuilt.tiles.length; index += 1) {
            expect(shifted.tiles[index]).toEqual(rebuilt.tiles[index])
        }
        expect(shifted.orderedTiles).toEqual(rebuilt.orderedTiles)
    })
})
