import { describe, expect, it } from 'vitest'
import { isValidThumbRange, parseRangeHeader } from '../../../src/main/util/media-range'

describe('parseRangeHeader', () => {
    it('解析单段区间', () => {
        expect(parseRangeHeader('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 })
        expect(parseRangeHeader('bytes=900-', 1000)).toEqual({ start: 900, end: 999 })
        expect(parseRangeHeader('bytes=900-5000', 1000)).toEqual({ start: 900, end: 999 })
    })

    it('解析后缀区间', () => {
        expect(parseRangeHeader('bytes=-100', 1000)).toEqual({ start: 900, end: 999 })
        expect(parseRangeHeader('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 })
    })

    it('空文件不接受任何区间', () => {
        expect(parseRangeHeader('bytes=-5', 0)).toBeNull()
        expect(parseRangeHeader('bytes=0-', 0)).toBeNull()
        expect(parseRangeHeader('bytes=-0', 0)).toBeNull()
    })

    it('拒绝非法与不可满足的区间', () => {
        expect(parseRangeHeader(null, 1000)).toBeNull()
        expect(parseRangeHeader('bytes=-', 1000)).toBeNull()
        expect(parseRangeHeader('bytes=1000-', 1000)).toBeNull()
        expect(parseRangeHeader('bytes=200-100', 1000)).toBeNull()
        expect(parseRangeHeader('items=0-1', 1000)).toBeNull()
        expect(parseRangeHeader('bytes=-0', 1000)).toBeNull()
    })
})

describe('isValidThumbRange', () => {
    it('接受落在 pack 范围内的条目', () => {
        expect(isValidThumbRange({ offset: 0, length: 100 }, 1000, 4096)).toBe(true)
        expect(isValidThumbRange({ offset: 900, length: 100 }, 1000, 4096)).toBe(true)
    })

    it('拒绝越界、负值与超大条目', () => {
        expect(isValidThumbRange({ offset: 950, length: 100 }, 1000, 4096)).toBe(false)
        expect(isValidThumbRange({ offset: -1, length: 10 }, 1000, 4096)).toBe(false)
        expect(isValidThumbRange({ offset: 0, length: 0 }, 1000, 4096)).toBe(false)
        expect(isValidThumbRange({ offset: 0, length: 5000 }, 10000, 4096)).toBe(false)
        expect(isValidThumbRange({ offset: 0.5, length: 10 }, 1000, 4096)).toBe(false)
    })
})
