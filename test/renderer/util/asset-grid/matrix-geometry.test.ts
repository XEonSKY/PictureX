import { describe, expect, it } from 'vitest'
import {
    matrixContentHeight,
    matrixGap,
    matrixRadius,
    matrixTiles,
    matrixVisibleRange,
    resolveMatrixMetrics,
} from '../../../../src/renderer/util/asset-grid/matrix-geometry.ts'
import type { AssetSummary } from '../../../../src/renderer/contracts'

/**
 * 构造测试用资产摘要。
 *
 * @param index 序号
 * @returns 资产摘要
 */
function makeAsset(index: number): AssetSummary {
    return {
        id: `dev-album-${String(index)}`,
        albumId: 'album',
        seq: index,
        filename: `${String(index)}.png`,
        kind: 'image',
        width: 1200,
        height: 800,
        takenAt: null,
        favorite: false,
        thumbUrl: null,
        originalUrl: null,
        previewUrl: null,
        size: 1024,
        addedAt: null,
    }
}

describe('matrix geometry', () => {
    it('缩放 50% 到 300% 之间瓦片边长落在 64 与 384 附近', () => {
        const small = resolveMatrixMetrics({ viewportWidth: 1200, gutter: 16, zoom: 0.5 })
        expect(small.tile).toBeGreaterThanOrEqual(64)
        expect(small.tile).toBeLessThan(140)
        const large = resolveMatrixMetrics({ viewportWidth: 1600, gutter: 16, zoom: 3 })
        expect(large.tile).toBeGreaterThan(300)
    })

    it('间距与圆角随缩放收紧', () => {
        expect(matrixGap(0.5)).toBe(1)
        expect(matrixGap(1)).toBe(4)
        expect(matrixGap(3)).toBe(8)
        expect(matrixRadius(0.5)).toBe(0)
        expect(matrixRadius(1)).toBe(8)
        expect(matrixRadius(3)).toBe(12)
    })

    it('画布高度按总数计算，已加载高度只覆盖已加载行', () => {
        const metrics = resolveMatrixMetrics({ viewportWidth: 1000, gutter: 16, zoom: 1 })
        const content = matrixContentHeight(metrics, 100, 16)
        const loaded = matrixContentHeight(metrics, 10, 16)
        expect(content).toBeGreaterThan(loaded)
        expect(content - loaded).toBeGreaterThan(0)
    })

    it('可见区间只覆盖视口与缓冲', () => {
        const metrics = resolveMatrixMetrics({ viewportWidth: 1000, gutter: 16, zoom: 1 })
        const range = matrixVisibleRange({
            metrics,
            scrollTop: 0,
            viewportHeight: 600,
            overscan: 120,
            count: 1000,
        })
        expect(range.startRow).toBe(0)
        expect(range.endRow).toBeGreaterThan(0)
        expect(range.endRow).toBeLessThan(10)
    })

    it('瓦片按行列铺开且互不重叠', () => {
        const metrics = resolveMatrixMetrics({ viewportWidth: 1000, gutter: 16, zoom: 1 })
        const items = Array.from({ length: 12 }, (_, index) => makeAsset(index))
        const tiles = matrixTiles({
            items,
            metrics,
            gutter: 16,
            startRow: 0,
            endRow: 3,
        })
        expect(tiles).toHaveLength(12)
        const first = tiles[0]
        const second = tiles[1]
        expect(first?.x).toBe(16)
        expect(second?.x).toBe(16 + metrics.stride)
        expect(tiles[metrics.columns]?.y).toBe(16 + metrics.stride)
    })
})
