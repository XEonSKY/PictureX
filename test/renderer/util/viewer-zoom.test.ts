import { describe, expect, it } from 'vitest'
import {
    clampViewerPan,
    clampViewerScale,
    MAX_VIEWER_SCALE,
    MIN_VIEWER_SCALE,
    stepViewerScale,
    viewerPanLimit,
} from '../../../src/renderer/util/viewer-zoom.ts'

describe('clampViewerScale', () => {
    it('钳在 5%~2000%', () => {
        expect(clampViewerScale(0.001)).toBe(MIN_VIEWER_SCALE)
        expect(clampViewerScale(99)).toBe(MAX_VIEWER_SCALE)
        expect(clampViewerScale(1.2)).toBe(1.2)
    })

    it('非法输入按 1 处理', () => {
        expect(clampViewerScale(Number.NaN)).toBe(1)
        expect(clampViewerScale(Number.POSITIVE_INFINITY)).toBe(1)
    })

    it('乘法步进不越界', () => {
        expect(stepViewerScale(MAX_VIEWER_SCALE, 1.2)).toBe(MAX_VIEWER_SCALE)
        expect(stepViewerScale(MIN_VIEWER_SCALE, 1 / 1.2)).toBe(MIN_VIEWER_SCALE)
    })
})

describe('平移边界', () => {
    it('内容小于视口时没有可移动空间', () => {
        expect(viewerPanLimit(400, 800)).toBe(0)
        expect(clampViewerPan(120, 400, 800)).toBe(0)
    })

    it('放大后上限是内容与视口差的一半', () => {
        expect(viewerPanLimit(1600, 800)).toBe(400)
        expect(clampViewerPan(999, 1600, 800)).toBe(400)
        expect(clampViewerPan(-999, 1600, 800)).toBe(-400)
    })
})
