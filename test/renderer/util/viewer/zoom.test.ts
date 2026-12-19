import { describe, expect, it } from 'vitest'
import { nextZoomLadder, shouldZoomOnWheel } from '../../../../src/renderer/util/viewer/zoom.ts'

describe('shouldZoomOnWheel', () => {
    it('鼠标滚轮缩放', () => {
        expect(shouldZoomOnWheel({ ctrlKey: false, deltaX: 0, deltaY: 100, deltaMode: 0 })).toBe(
            true,
        )
        expect(shouldZoomOnWheel({ ctrlKey: false, deltaX: 0, deltaY: -100, deltaMode: 1 })).toBe(
            true,
        )
    })

    it('触控板双指滑动不缩放', () => {
        expect(shouldZoomOnWheel({ ctrlKey: false, deltaX: 30, deltaY: 3, deltaMode: 0 })).toBe(
            false,
        )
        expect(shouldZoomOnWheel({ ctrlKey: false, deltaX: 0, deltaY: 5, deltaMode: 0 })).toBe(
            false,
        )
    })

    it('捏合（ctrlKey）始终缩放', () => {
        expect(shouldZoomOnWheel({ ctrlKey: true, deltaX: 40, deltaY: 2, deltaMode: 0 })).toBe(true)
    })
})

describe('nextZoomLadder', () => {
    it('向上吸收到下一档', () => {
        expect(nextZoomLadder(1, 'in')).toBe(1.5)
        expect(nextZoomLadder(1.2, 'in')).toBe(1.5)
        expect(nextZoomLadder(2, 'in')).toBe(3)
    })

    it('向下吸收到上一档', () => {
        expect(nextZoomLadder(1, 'out')).toBe(0.75)
        expect(nextZoomLadder(1.2, 'out')).toBe(1)
        expect(nextZoomLadder(2, 'out')).toBe(1.5)
    })

    it('两端停在缩放极限', () => {
        expect(nextZoomLadder(8, 'in')).toBe(20)
        expect(nextZoomLadder(0.25, 'out')).toBe(0.05)
    })
})
