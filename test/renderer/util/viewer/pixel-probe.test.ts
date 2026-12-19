import { describe, expect, it } from 'vitest'
import { mapToImagePixel, probeSurface } from '../../../../src/renderer/util/viewer/pixel-probe.ts'

describe('mapToImagePixel', () => {
    const rect = { left: 100, top: 50, width: 200, height: 100 }
    const natural = { width: 400, height: 200 }

    it('按显示矩形比例换算原图坐标', () => {
        expect(mapToImagePixel(rect, natural, 100, 50)).toEqual({ x: 0, y: 0 })
        expect(mapToImagePixel(rect, natural, 299, 149)).toEqual({ x: 398, y: 198 })
        expect(mapToImagePixel(rect, natural, 200, 100)).toEqual({ x: 200, y: 100 })
    })

    it('指针在图片外时返回 null', () => {
        expect(mapToImagePixel(rect, natural, 99, 100)).toBeNull()
        expect(mapToImagePixel(rect, natural, 200, 150)).toBeNull()
        expect(mapToImagePixel({ left: 0, top: 0, width: 0, height: 0 }, natural, 1, 1)).toBeNull()
    })
})

describe('probeSurface', () => {
    it('读取指定像素的 RGBA', () => {
        const data = new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8])
        const surface = probeSurface(data, 2, 1)
        expect(surface.read(1, 0)).toEqual({ x: 1, y: 0, r: 5, g: 6, b: 7, a: 8 })
    })
})
