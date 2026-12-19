import { describe, expect, it } from 'vitest'
import { resolveMatrixMetrics } from '../../../../src/renderer/util/asset-grid/matrix-geometry.ts'
import {
    gridZoomLadder,
    gridZoomMax,
    gridZoomMin,
    gridZoomPercent,
    normalizeStoredZoom,
    snapGridZoom,
    stepGridZoom,
} from '../../../../src/renderer/util/asset-grid/use-grid-zoom.ts'

/** 桌面端常用窗口宽度：这些宽度下相邻档位必须换出不同几何。 */
const desktopWidths = [1024, 1280, 1440, 1920]

/** 取某一窗口宽度下的矩阵几何。 */
function metricsAt(viewportWidth: number, zoom: number): { columns: number; tile: number } {
    const metrics = resolveMatrixMetrics({ viewportWidth, gutter: 16, zoom })
    return { columns: metrics.columns, tile: metrics.tile }
}

describe('grid zoom ladder', () => {
    it('阶梯严格递增、落在上下限内且不含被删档位', () => {
        expect(gridZoomLadder[0]).toBe(gridZoomMin)
        expect(gridZoomLadder[gridZoomLadder.length - 1]).toBe(gridZoomMax)
        expect(gridZoomLadder).toEqual([0.5, 0.75, 1, 1.25, 1.5, 2, 3])
        for (let index = 1; index < gridZoomLadder.length; index += 1) {
            expect(gridZoomLadder[index]).toBeGreaterThan(gridZoomLadder[index - 1] as number)
        }
        for (const removed of [1.75, 2.25, 2.5, 2.75]) {
            expect(gridZoomLadder).not.toContain(removed)
        }
    })

    it('任意比例吸附到最近一档，并列时取更大一档，非法值回退 100%', () => {
        expect(snapGridZoom(1.1)).toBe(1)
        expect(snapGridZoom(1.14)).toBe(1.25)
        expect(snapGridZoom(0.1)).toBe(0.5)
        expect(snapGridZoom(9)).toBe(3)
        expect(snapGridZoom(Number.NaN)).toBe(1)
        // 1.75 夹在 1.5 与 2 中间，向上吸附。
        expect(snapGridZoom(1.75)).toBe(2)
        expect(snapGridZoom(2.5)).toBe(3)
        expect(snapGridZoom(2.24)).toBe(2)
    })

    it('每次只走一档，端点不越界，被删档位不再出现', () => {
        expect(stepGridZoom(1, 1)).toBe(1.25)
        expect(stepGridZoom(1, -1)).toBe(0.75)
        expect(stepGridZoom(1.5, 1)).toBe(2)
        expect(stepGridZoom(2, -1)).toBe(1.5)
        expect(stepGridZoom(2, 1)).toBe(3)
        expect(stepGridZoom(3, 1)).toBe(3)
        expect(stepGridZoom(0.5, -1)).toBe(0.5)
        expect(stepGridZoom(1.1, 1)).toBe(1.25)
    })

    it('从 100% 逐档走到底，恰好覆盖整张阶梯', () => {
        const seen: number[] = [1]
        let current = 1
        while (current < gridZoomMax) {
            current = stepGridZoom(current, 1)
            seen.push(current)
        }
        expect(seen).toEqual([1, 1.25, 1.5, 2, 3])
        current = 1
        const down: number[] = [1]
        while (current > gridZoomMin) {
            current = stepGridZoom(current, -1)
            down.push(current)
        }
        expect(down).toEqual([1, 0.75, 0.5])
    })

    it('相邻档位在桌面宽度下换出不同的瓦片尺寸', () => {
        for (let index = 1; index < gridZoomLadder.length; index += 1) {
            const previous = gridZoomLadder[index - 1] as number
            const next = gridZoomLadder[index] as number
            for (const width of desktopWidths) {
                const before = metricsAt(width, previous)
                const after = metricsAt(width, next)
                const sameColumnsAndTile =
                    before.columns === after.columns && before.tile === after.tile
                expect(
                    sameColumnsAndTile,
                    `${String(previous)} -> ${String(next)} 在 ${String(width)}px 下没有变化`,
                ).toBe(false)
            }
        }
    })

    it('1440px 下每一档的瓦片边长至少差 8px', () => {
        for (let index = 1; index < gridZoomLadder.length; index += 1) {
            const previous = gridZoomLadder[index - 1] as number
            const next = gridZoomLadder[index] as number
            const before = metricsAt(1440, previous)
            const after = metricsAt(1440, next)
            expect(Math.abs(after.tile - before.tile)).toBeGreaterThanOrEqual(8)
        }
    })

    it('被删档位的判定依据：840px 下 2.5 / 2.75 / 3 几何完全相同', () => {
        const base = metricsAt(840, 2.5)
        expect(metricsAt(840, 2.75)).toEqual(base)
        expect(metricsAt(840, 3)).toEqual(base)
        // 1440px 下 2.75 与 3 也仍然同尺寸。
        expect(metricsAt(1440, 2.75)).toEqual(metricsAt(1440, 3))
    })
})

describe('grid zoom 旧值兼容', () => {
    it('旧倍率吸附到新阶梯', () => {
        expect(normalizeStoredZoom(1.75)).toBe(2)
        expect(normalizeStoredZoom(2.25)).toBe(2)
        expect(normalizeStoredZoom(2.5)).toBe(3)
        expect(normalizeStoredZoom(2.75)).toBe(3)
        expect(normalizeStoredZoom(0.6)).toBe(0.5)
        expect(normalizeStoredZoom(0.9)).toBe(1)
        expect(normalizeStoredZoom(3)).toBe(3)
    })

    it('旧档位下标吸附到新阶梯', () => {
        expect(normalizeStoredZoom(0)).toBe(0.5)
        expect(normalizeStoredZoom(4)).toBe(1.5)
        expect(normalizeStoredZoom(6)).toBe(2)
        expect(normalizeStoredZoom(8)).toBe(3)
        expect(normalizeStoredZoom(10)).toBe(3)
        // 超出自增区间或非数字一律回退 100%。
        expect(normalizeStoredZoom(11)).toBe(3)
        expect(normalizeStoredZoom(-1)).toBe(0.5)
        expect(normalizeStoredZoom(Number.NaN)).toBe(1)
    })

    it('百分比文案只显示阶梯上的档位', () => {
        expect(gridZoomPercent(1)).toBe('100%')
        expect(gridZoomPercent(1.74)).toBe('150%')
        expect(gridZoomPercent(1.9)).toBe('200%')
        expect(gridZoomPercent(2.6)).toBe('300%')
        expect(gridZoomPercent(0.52)).toBe('50%')
    })
})
