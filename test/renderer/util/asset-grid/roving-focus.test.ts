import { describe, expect, it } from 'vitest'
import { nextRovingIndex } from '../../../../src/renderer/util/asset-grid/roving-focus.ts'

describe('nextRovingIndex', () => {
    it('左右逐格移动并在边界停住', () => {
        expect(nextRovingIndex(1, 'ArrowRight', 4, 10)).toBe(2)
        expect(nextRovingIndex(1, 'ArrowLeft', 4, 10)).toBe(0)
        expect(nextRovingIndex(0, 'ArrowLeft', 4, 10)).toBeNull()
        expect(nextRovingIndex(9, 'ArrowRight', 4, 10)).toBeNull()
    })

    it('上下按列数跳行，越界时不移动', () => {
        expect(nextRovingIndex(5, 'ArrowUp', 4, 10)).toBe(1)
        expect(nextRovingIndex(5, 'ArrowDown', 4, 10)).toBe(9)
        expect(nextRovingIndex(1, 'ArrowUp', 4, 10)).toBeNull()
        expect(nextRovingIndex(8, 'ArrowDown', 4, 10)).toBeNull()
    })

    it('列表只有一列时上下即逐行', () => {
        expect(nextRovingIndex(2, 'ArrowDown', 1, 5)).toBe(3)
        expect(nextRovingIndex(2, 'ArrowUp', 1, 5)).toBe(1)
    })

    it('Home / End 跳到首尾，已在首尾时不移动', () => {
        expect(nextRovingIndex(4, 'Home', 4, 10)).toBe(0)
        expect(nextRovingIndex(4, 'End', 4, 10)).toBe(9)
        expect(nextRovingIndex(0, 'Home', 4, 10)).toBeNull()
        expect(nextRovingIndex(9, 'End', 4, 10)).toBeNull()
    })

    it('其它按键与空列表不移动', () => {
        expect(nextRovingIndex(0, 'a', 4, 10)).toBeNull()
        expect(nextRovingIndex(0, 'ArrowDown', 4, 0)).toBeNull()
    })
})
