import { describe, expect, it } from 'vitest'
import { histogramFromRgba, pixelAt } from '../../../../src/renderer/util/viewer/histogram.ts'

/** 造一段 RGBA 数据：两黑两白。 */
function rgbaOf(...pixels: [number, number, number, number][]): Uint8ClampedArray {
    return new Uint8ClampedArray(pixels.flat())
}

describe('histogramFromRgba', () => {
    it('按通道统计并给出峰值', () => {
        const data = rgbaOf(
            [0, 0, 0, 255],
            [255, 255, 255, 255],
            [255, 0, 0, 255],
            [0, 255, 0, 255],
        )
        const hist = histogramFromRgba(data)
        expect(hist.red[0]).toBe(2)
        expect(hist.red[255]).toBe(2)
        expect(hist.green[255]).toBe(2)
        expect(hist.blue[0]).toBe(3)
        expect(hist.blue[255]).toBe(1)
        // 峰值取四条通道里的最大计数：蓝通道 0 桶有 3 个像素。
        expect(hist.peak).toBe(3)
    })

    it('支持降采样桶数', () => {
        const hist = histogramFromRgba(rgbaOf([0, 0, 0, 255], [255, 255, 255, 255]), 4)
        expect(hist.red).toHaveLength(4)
        expect(hist.red[0]).toBe(1)
        expect(hist.red[3]).toBe(1)
    })

    it('桶数非法时抛错', () => {
        expect(() => histogramFromRgba(new Uint8ClampedArray(4), 0)).toThrow(RangeError)
        expect(() => histogramFromRgba(new Uint8ClampedArray(4), 300)).toThrow(RangeError)
    })
})

describe('pixelAt', () => {
    it('按行列取像素', () => {
        const data = rgbaOf([1, 2, 3, 4], [5, 6, 7, 8])
        expect(pixelAt(data, 2, 1, 0)).toEqual({ r: 5, g: 6, b: 7, a: 8 })
        expect(pixelAt(data, 2, 0, 1)).toBeNull()
        expect(pixelAt(data, 2, -1, 0)).toBeNull()
    })
})
