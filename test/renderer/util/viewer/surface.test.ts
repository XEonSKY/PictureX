import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
    useViewerSurface,
    type ViewerFitMode,
} from '../../../../src/renderer/util/viewer/surface.ts'

/** 单元测试跑在 node 环境：补一个只记录监听的 window 桩。 */
beforeAll(() => {
    vi.stubGlobal('window', {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    })
})

/** 造一个够用的图片节点：只提供取景换算需要的布局与原始尺寸。 */
function makeImage(
    width: number,
    height: number,
    naturalWidth: number,
    naturalHeight = naturalWidth,
) {
    return {
        offsetWidth: width,
        offsetHeight: height,
        naturalWidth,
        naturalHeight,
        style: {} as CSSStyleDeclaration,
    } as unknown as HTMLElement
}

/** 造一个够用的舞台节点。 */
function makeStage(width: number, height: number) {
    return {
        clientWidth: width,
        clientHeight: height,
        getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    } as unknown as HTMLElement
}

/** 在固定舞台尺寸下装配一份查看器状态机。 */
function setup(fit = { width: 600, height: 400 }, natural = { width: 1200, height: 800 }) {
    const image = makeImage(fit.width, fit.height, natural.width, natural.height)
    const stage = makeStage(900, 700)
    const surface = useViewerSurface({ image: () => image, stage: () => stage })
    return { surface, image, stage }
}

describe('useViewerSurface 取景方式', () => {
    it('四种方式按布局尺寸换算倍率', () => {
        const { surface } = setup()
        surface.setFitMode('actual')
        expect(surface.scale.value).toBeCloseTo(2)
        surface.setFitMode('fit-width')
        expect(surface.scale.value).toBeCloseTo(1.5)
        surface.setFitMode('fill')
        expect(surface.scale.value).toBeCloseTo(1.75)
        surface.setFitMode('fit')
        expect(surface.scale.value).toBe(1)
        expect(surface.fitMode.value).toBe<ViewerFitMode>('fit')
    })

    it('切换取景方式时平移归零', () => {
        const { surface } = setup()
        surface.setPan(120, 80)
        surface.setFitMode('actual')
        expect(surface.panX.value).toBe(0)
        expect(surface.panY.value).toBe(0)
    })

    it('图片小于窗口时 1:1 与适应同值，双击直接从 200% 起步', () => {
        const { surface } = setup({ width: 1200, height: 800 }, { width: 600, height: 400 })
        surface.onDoubleClick({ clientX: 0, clientY: 0 } as MouseEvent)
        expect(surface.scale.value).toBeCloseTo(2)
    })

    it('双击按 适应 → 1:1 → 两倍 → 适应 循环', () => {
        const { surface } = setup()
        const click = { clientX: 300, clientY: 200 } as MouseEvent
        surface.onDoubleClick(click)
        expect(surface.fitMode.value).toBe('actual')
        expect(surface.scale.value).toBeCloseTo(2)
        surface.onDoubleClick(click)
        expect(surface.scale.value).toBeCloseTo(4)
        surface.onDoubleClick(click)
        expect(surface.scale.value).toBe(1)
        expect(surface.fitMode.value).toBe('fit')
    })
})

describe('useViewerSurface 指针静止', () => {
    it('静止两秒后置 pointerIdle，活动时立即复位', () => {
        vi.useFakeTimers()
        const { surface } = setup()
        surface.notePointerActivity()
        expect(surface.pointerIdle.value).toBe(false)
        vi.advanceTimersByTime(2000)
        expect(surface.pointerIdle.value).toBe(true)
        surface.notePointerActivity()
        expect(surface.pointerIdle.value).toBe(false)
        surface.dispose()
        vi.useRealTimers()
    })
})
