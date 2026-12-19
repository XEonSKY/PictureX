import { describe, expect, it } from 'vitest'
import {
    applyAspect,
    clampRect,
    mapCropToOutput,
    moveRect,
    rectForAspect,
    resizeRect,
    rotationOutputSize,
} from '../../../src/renderer/util/crop-geometry.ts'
import type { CropRect } from '../../../src/renderer/util/crop-geometry.ts'

/** 断言裁剪框各边接近期望值（浮点比例换算会引入极小误差）。 */
function expectRect(actual: CropRect, expected: CropRect): void {
    expect(actual.x).toBeCloseTo(expected.x, 6)
    expect(actual.y).toBeCloseTo(expected.y, 6)
    expect(actual.width).toBeCloseTo(expected.width, 6)
    expect(actual.height).toBeCloseTo(expected.height, 6)
}

describe('clampRect', () => {
    it('把负坐标的框夹回图内', () => {
        expectRect(
            clampRect({ x: -20, y: -30, width: 50, height: 40 }, { width: 400, height: 300 }),
            {
                x: 0,
                y: 0,
                width: 50,
                height: 40,
            },
        )
    })

    it('右下越界时同时回收位置与尺寸', () => {
        expectRect(
            clampRect({ x: 380, y: 290, width: 100, height: 100 }, { width: 400, height: 300 }),
            { x: 300, y: 200, width: 100, height: 100 },
        )
        expectRect(
            clampRect({ x: 0, y: 0, width: 800, height: 600 }, { width: 400, height: 300 }),
            { x: 0, y: 0, width: 400, height: 300 },
        )
    })

    it('零宽与负高收敛为最小边长 8px', () => {
        expectRect(clampRect({ x: 0, y: 0, width: 0, height: -5 }, { width: 400, height: 300 }), {
            x: 0,
            y: 0,
            width: 8,
            height: 8,
        })
    })

    it('1×1 图像退化为整张图，不产生虚尺寸', () => {
        expectRect(clampRect({ x: 5, y: 5, width: 800, height: 600 }, { width: 1, height: 1 }), {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        })
    })

    it('非有限数值退回安全值', () => {
        const rect = clampRect(
            { x: Number.NaN, y: Number.POSITIVE_INFINITY, width: 100, height: 100 },
            { width: 400, height: 300 },
        )
        expect(Number.isFinite(rect.x)).toBe(true)
        expect(Number.isFinite(rect.y)).toBe(true)
        expect(rect.width).toBe(100)
        expect(rect.height).toBe(100)
    })
})

describe('rectForAspect', () => {
    it('free 返回整图', () => {
        expectRect(rectForAspect('free', { width: 400, height: 300 }), {
            x: 0,
            y: 0,
            width: 400,
            height: 300,
        })
    })

    it('square 在横图上取居中正方形', () => {
        expectRect(rectForAspect('square', { width: 400, height: 300 }), {
            x: 50,
            y: 0,
            width: 300,
            height: 300,
        })
    })

    it('original 与原图比例一致', () => {
        expectRect(rectForAspect('original', { width: 640, height: 480 }), {
            x: 0,
            y: 0,
            width: 640,
            height: 480,
        })
        expectRect(rectForAspect('fourThree', { width: 640, height: 480 }), {
            x: 0,
            y: 0,
            width: 640,
            height: 480,
        })
    })

    it('sixteenNine 在横图与竖图上都居中且不越界', () => {
        expectRect(rectForAspect('sixteenNine', { width: 400, height: 300 }), {
            x: 0,
            y: 37.5,
            width: 400,
            height: 225,
        })
        expectRect(rectForAspect('sixteenNine', { width: 300, height: 400 }), {
            x: 0,
            y: 115.625,
            width: 300,
            height: 168.75,
        })
    })
})

describe('applyAspect', () => {
    it('居中选择时保持框中心并放大到目标比例', () => {
        expectRect(
            applyAspect(
                { x: 100, y: 100, width: 200, height: 100 },
                'square',
                {
                    width: 800,
                    height: 600,
                },
                'center',
            ),
            { x: 100, y: 50, width: 200, height: 200 },
        )
    })

    it('左上锚点保持左上角不动', () => {
        expectRect(
            applyAspect(
                { x: 100, y: 100, width: 200, height: 100 },
                'square',
                {
                    width: 800,
                    height: 600,
                },
                'topLeft',
            ),
            { x: 100, y: 100, width: 200, height: 200 },
        )
    })

    it('放大后越界会夹回图内', () => {
        expectRect(
            applyAspect(
                { x: 0, y: 0, width: 800, height: 20 },
                'sixteenNine',
                {
                    width: 800,
                    height: 600,
                },
                'center',
            ),
            { x: 0, y: 0, width: 800, height: 450 },
        )
    })

    it('free 只做夹取', () => {
        expectRect(
            applyAspect(
                { x: -40, y: -40, width: 200, height: 200 },
                'free',
                {
                    width: 800,
                    height: 600,
                },
                'center',
            ),
            { x: 0, y: 0, width: 200, height: 200 },
        )
    })
})

describe('resizeRect', () => {
    it('free 下 se 角同时改变宽高', () => {
        expectRect(
            resizeRect(
                { x: 100, y: 100, width: 200, height: 150 },
                'se',
                50,
                60,
                {
                    width: 800,
                    height: 600,
                },
                'free',
            ),
            { x: 100, y: 100, width: 250, height: 210 },
        )
    })

    it('free 下 nw 角反向移动左上角', () => {
        expectRect(
            resizeRect(
                { x: 100, y: 100, width: 200, height: 150 },
                'nw',
                40,
                30,
                {
                    width: 800,
                    height: 600,
                },
                'free',
            ),
            { x: 140, y: 130, width: 160, height: 120 },
        )
    })

    it('nw 拖过边界时停在图像左上角且保留最小边', () => {
        expectRect(
            resizeRect(
                { x: 100, y: 100, width: 200, height: 150 },
                'nw',
                -500,
                -500,
                {
                    width: 800,
                    height: 600,
                },
                'free',
            ),
            { x: 0, y: 0, width: 300, height: 250 },
        )
    })

    it('e 边拖出右边界时贴合图边', () => {
        expectRect(
            resizeRect(
                { x: 0, y: 0, width: 700, height: 100 },
                'e',
                300,
                0,
                {
                    width: 800,
                    height: 600,
                },
                'free',
            ),
            { x: 0, y: 0, width: 800, height: 100 },
        )
    })

    it('16:9 下 se 角按比例换算高度', () => {
        expectRect(
            resizeRect(
                { x: 0, y: 0, width: 160, height: 90 },
                'se',
                160,
                0,
                {
                    width: 800,
                    height: 600,
                },
                'sixteenNine',
            ),
            { x: 0, y: 0, width: 320, height: 180 },
        )
    })

    it('16:9 下 se 角放大到极限时保持比例且不越界', () => {
        expectRect(
            resizeRect(
                { x: 0, y: 0, width: 160, height: 90 },
                'se',
                1000,
                0,
                {
                    width: 800,
                    height: 600,
                },
                'sixteenNine',
            ),
            { x: 0, y: 0, width: 800, height: 450 },
        )
    })

    it('square 下 e 边以纵向中心为锚点', () => {
        expectRect(
            resizeRect(
                { x: 100, y: 100, width: 100, height: 100 },
                'e',
                100,
                0,
                {
                    width: 800,
                    height: 600,
                },
                'square',
            ),
            { x: 100, y: 50, width: 200, height: 200 },
        )
    })

    it('square 下 n 边以横向中心为锚点', () => {
        expectRect(
            resizeRect(
                { x: 100, y: 100, width: 100, height: 100 },
                'n',
                0,
                -50,
                {
                    width: 800,
                    height: 600,
                },
                'square',
            ),
            { x: 75, y: 50, width: 150, height: 150 },
        )
    })
})

describe('moveRect', () => {
    it('平移后夹在图像内', () => {
        expectRect(
            moveRect({ x: 100, y: 100, width: 200, height: 150 }, 600, 600, {
                width: 800,
                height: 600,
            }),
            { x: 600, y: 450, width: 200, height: 150 },
        )
        expectRect(
            moveRect({ x: 100, y: 100, width: 200, height: 150 }, -600, -600, {
                width: 800,
                height: 600,
            }),
            { x: 0, y: 0, width: 200, height: 150 },
        )
    })
})

describe('rotationOutputSize', () => {
    it('90 与 270 交换宽高，0 与 180 保持', () => {
        expect(rotationOutputSize({ width: 100, height: 50 }, 0)).toEqual({
            width: 100,
            height: 50,
        })
        expect(rotationOutputSize({ width: 100, height: 50 }, 90)).toEqual({
            width: 50,
            height: 100,
        })
        expect(rotationOutputSize({ width: 100, height: 50 }, 180)).toEqual({
            width: 100,
            height: 50,
        })
        expect(rotationOutputSize({ width: 100, height: 50 }, 270)).toEqual({
            width: 50,
            height: 100,
        })
    })
})

describe('mapCropToOutput', () => {
    const image = { width: 100, height: 50 }

    it('无旋转无翻转时保持原样', () => {
        expectRect(
            mapCropToOutput({ x: 10, y: 5, width: 30, height: 40 }, image, 0, false, false),
            { x: 10, y: 5, width: 30, height: 40 },
        )
    })

    it('90° 旋转后宽高互换并落到原图坐标', () => {
        expectRect(
            mapCropToOutput({ x: 10, y: 20, width: 20, height: 30 }, image, 90, false, false),
            { x: 20, y: 20, width: 30, height: 20 },
        )
    })

    it('180° 旋转叠加水平翻转会撤销水平位移', () => {
        expectRect(
            mapCropToOutput({ x: 10, y: 10, width: 20, height: 10 }, image, 180, true, false),
            { x: 10, y: 30, width: 20, height: 10 },
        )
    })

    it('270° 旋转映射回原图左下区域', () => {
        expectRect(
            mapCropToOutput({ x: 10, y: 20, width: 20, height: 30 }, image, 270, false, false),
            { x: 50, y: 10, width: 30, height: 20 },
        )
    })

    it('90° 旋转叠加垂直翻转', () => {
        expectRect(
            mapCropToOutput({ x: 10, y: 20, width: 20, height: 30 }, image, 90, false, true),
            { x: 20, y: 10, width: 30, height: 20 },
        )
    })

    it('显示框越界时先夹到显示尺寸再映射', () => {
        expectRect(
            mapCropToOutput({ x: 0, y: 0, width: 500, height: 500 }, image, 90, false, false),
            { x: 0, y: 0, width: 100, height: 50 },
        )
    })
})
