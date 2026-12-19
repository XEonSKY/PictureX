import { describe, expect, it } from 'vitest'
import {
    applyMatrix,
    editorMatrix,
    invert,
    multiply,
    outputMatrix,
    previewMatrix,
} from '../../../src/renderer/util/editor-core.ts'
import type { CropSize } from '../../../src/renderer/util/crop-geometry.ts'

/** 便于断言的源图尺寸。 */
const SIZE: CropSize = { width: 400, height: 300 }

describe('编辑器变换矩阵', () => {
    it('不旋转不翻转时是单位映射', () => {
        const matrix = editorMatrix(SIZE, 0, false, false)
        expect(applyMatrix(matrix, { x: 0, y: 0 })).toEqual({ x: 0, y: 0 })
        expect(applyMatrix(matrix, { x: 400, y: 300 })).toEqual({ x: 400, y: 300 })
    })

    it('顺时针 90° 把源图四角映射到显示框四角', () => {
        const matrix = editorMatrix(SIZE, 90, false, false)
        // 显示空间变成 300 × 400；旋转由三角函数算出，按浮点误差断言。
        const corners = [
            [
                { x: 0, y: 0 },
                { x: 300, y: 0 },
            ],
            [
                { x: 400, y: 0 },
                { x: 300, y: 400 },
            ],
            [
                { x: 400, y: 300 },
                { x: 0, y: 400 },
            ],
            [
                { x: 0, y: 300 },
                { x: 0, y: 0 },
            ],
        ] as const
        for (const [source, expected] of corners) {
            const point = applyMatrix(matrix, source)
            expect(point.x).toBeCloseTo(expected.x, 6)
            expect(point.y).toBeCloseTo(expected.y, 6)
        }
    })

    it('翻转把对应角映射到镜像位置', () => {
        const horizontal = editorMatrix(SIZE, 0, true, false)
        expect(applyMatrix(horizontal, { x: 0, y: 0 })).toEqual({ x: 400, y: 0 })
        const vertical = editorMatrix(SIZE, 0, false, true)
        expect(applyMatrix(vertical, { x: 0, y: 0 })).toEqual({ x: 0, y: 300 })
    })

    it('裁剪平移把裁剪框左上角带到输出原点', () => {
        const matrix = editorMatrix(SIZE, 0, false, false, {
            x: 40,
            y: 20,
            width: 100,
            height: 80,
        })
        expect(applyMatrix(matrix, { x: 40, y: 20 })).toEqual({ x: 0, y: 0 })
        expect(applyMatrix(matrix, { x: 140, y: 100 })).toEqual({ x: 100, y: 80 })
    })

    it('预览缩放作用在显示坐标之后，旋转平移量同步缩放', () => {
        // 顺时针 90°：源 (0,0) → 显示 (300,0)，(400,0) → 显示 (300,400)。
        const matrix = previewMatrix(SIZE, 90, false, false, 0.5)
        const at = (x: number, y: number) => {
            const point = applyMatrix(matrix, { x, y })
            return { x: Math.round(point.x) + 0, y: Math.round(point.y) + 0 }
        }
        expect(at(0, 0)).toEqual({ x: 150, y: 0 })
        expect(at(400, 0)).toEqual({ x: 150, y: 200 })
        expect(at(400, 300)).toEqual({ x: 0, y: 200 })
    })

    it('输出缩放把裁剪区域等比缩小', () => {
        const crop = { x: 40, y: 20, width: 100, height: 80 }
        const matrix = outputMatrix(SIZE, 0, false, false, crop, 0.5)
        expect(applyMatrix(matrix, { x: 40, y: 20 })).toEqual({ x: 0, y: 0 })
        expect(applyMatrix(matrix, { x: 140, y: 100 })).toEqual({ x: 50, y: 40 })
    })

    it('翻转作用在显示坐标：旋转 90° 后水平翻转仍是左右镜像', () => {
        const expectPoint = (matrix: ReturnType<typeof editorMatrix>, x: number, y: number) => {
            const point = applyMatrix(matrix, { x, y })
            // 旋转矩阵会带出 -0，加法归一成正零便于深比较。
            return { x: Math.round(point.x) + 0, y: Math.round(point.y) + 0 }
        }
        // 顺时针 90°：源图 (0,0) → 显示 (300,0)，(400,0) → 显示 (300,400)。
        const plain = editorMatrix(SIZE, 90, false, false)
        expect(expectPoint(plain, 0, 0)).toEqual({ x: 300, y: 0 })
        expect(expectPoint(plain, 400, 0)).toEqual({ x: 300, y: 400 })
        // 水平翻转把显示的 x 轴镜像：300 → 0，y 不变。
        const flipped = editorMatrix(SIZE, 90, true, false)
        expect(expectPoint(flipped, 0, 0)).toEqual({ x: 0, y: 0 })
        expect(expectPoint(flipped, 400, 0)).toEqual({ x: 0, y: 400 })
        // 垂直翻转只改显示的 y 轴。
        const flippedV = editorMatrix(SIZE, 90, false, true)
        expect(expectPoint(flippedV, 0, 0)).toEqual({ x: 300, y: 400 })
        expect(expectPoint(flippedV, 400, 0)).toEqual({ x: 300, y: 0 })
    })

    it('翻转在显示坐标里按显示宽高镜像', () => {
        // 旋转 270°：源 (0,0) → 显示 (0,400)，(400,0) → 显示 (0,0)；水平翻转镜像 x。
        const matrix = editorMatrix(SIZE, 270, true, false)
        const at = (x: number, y: number) => {
            const point = applyMatrix(matrix, { x, y })
            // 旋转矩阵会带出 -0，加法归一成正零便于深比较。
            return { x: Math.round(point.x) + 0, y: Math.round(point.y) + 0 }
        }
        expect(at(0, 0)).toEqual({ x: 300, y: 400 })
        expect(at(400, 0)).toEqual({ x: 300, y: 0 })
    })

    it('四种旋转与翻转组合都能逆变换回源坐标', () => {
        for (const rotation of [0, 90, 180, 270] as const) {
            for (const flipH of [false, true]) {
                for (const flipV of [false, true]) {
                    const matrix = editorMatrix(SIZE, rotation, flipH, flipV)
                    const roundTrip = multiply(invert(matrix), matrix)
                    const point = applyMatrix(roundTrip, { x: 123, y: 45 })
                    expect(point.x).toBeCloseTo(123, 6)
                    expect(point.y).toBeCloseTo(45, 6)
                }
            }
        }
    })
})
