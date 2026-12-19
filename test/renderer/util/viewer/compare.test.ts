import { describe, expect, it } from 'vitest'
import { compareNeighborIndex } from '../../../../src/renderer/util/viewer/compare.ts'

/** 全部项都可对比。 */
const all = (): boolean => true

describe('compareNeighborIndex', () => {
    it('优先取下一项，末项回退上一项', () => {
        expect(compareNeighborIndex(1, 3, all)).toBe(2)
        expect(compareNeighborIndex(2, 3, all)).toBe(1)
    })

    it('跳过不可对比的相邻项', () => {
        expect(compareNeighborIndex(0, 4, (index) => index !== 1)).toBe(2)
    })

    it('只有一项或越界时没有对比目标', () => {
        expect(compareNeighborIndex(0, 1, all)).toBeNull()
        expect(compareNeighborIndex(-1, 3, all)).toBeNull()
        expect(compareNeighborIndex(3, 3, all)).toBeNull()
    })
})
