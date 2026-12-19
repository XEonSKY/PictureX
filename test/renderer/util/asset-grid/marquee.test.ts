import { describe, expect, it } from 'vitest'
import {
    marqueeHitIndices,
    marqueeIntersects,
    normalizeMarquee,
} from '../../../../src/renderer/util/asset-grid/marquee.ts'

describe('marquee', () => {
    it('把反向拖拽归一化成左上/右下矩形', () => {
        expect(normalizeMarquee(120, 90, 20, 10)).toEqual({
            left: 20,
            top: 10,
            right: 120,
            bottom: 90,
        })
    })

    it('含边界的相交判定', () => {
        const rect = { left: 0, top: 0, right: 10, bottom: 10 }
        expect(marqueeIntersects(rect, { left: 10, top: 10, right: 20, bottom: 20 })).toBe(true)
        expect(marqueeIntersects(rect, { left: 11, top: 0, right: 20, bottom: 10 })).toBe(false)
    })

    it('只返回与框选相交的瓦片下标', () => {
        const tiles = [
            { index: 0, left: 0, top: 0, right: 10, bottom: 10 },
            { index: 1, left: 20, top: 0, right: 30, bottom: 10 },
            { index: 2, left: 0, top: 20, right: 10, bottom: 30 },
        ]
        expect(marqueeHitIndices(tiles, { left: 5, top: 5, right: 25, bottom: 15 })).toEqual([0, 1])
    })
})
