import { describe, expect, it } from 'vitest'
import { nextExplorerIndex } from '../../../../src/renderer/util/asset-grid/explorer-keys.ts'

/** 10 项、4 列的网格。 */
const grid = { count: 10, columns: 4, pageRows: 2 } as const

describe('nextExplorerIndex', () => {
    it('左右键在同一行内移动，不跨行', () => {
        expect(nextExplorerIndex({ ...grid, current: 0, key: 'ArrowRight' })).toBe(1)
        expect(nextExplorerIndex({ ...grid, current: 3, key: 'ArrowRight' })).toBeNull()
        expect(nextExplorerIndex({ ...grid, current: 4, key: 'ArrowLeft' })).toBeNull()
        expect(nextExplorerIndex({ ...grid, current: 5, key: 'ArrowLeft' })).toBe(4)
    })

    it('上下键按列步进，越界返回 null', () => {
        expect(nextExplorerIndex({ ...grid, current: 1, key: 'ArrowDown' })).toBe(5)
        expect(nextExplorerIndex({ ...grid, current: 1, key: 'ArrowUp' })).toBeNull()
        expect(nextExplorerIndex({ ...grid, current: 9, key: 'ArrowDown' })).toBeNull()
    })

    it('Home/End 与翻页夹在范围内', () => {
        expect(nextExplorerIndex({ ...grid, current: 5, key: 'Home' })).toBe(0)
        expect(nextExplorerIndex({ ...grid, current: 5, key: 'End' })).toBe(9)
        expect(nextExplorerIndex({ ...grid, current: 6, key: 'PageUp' })).toBe(0)
        expect(nextExplorerIndex({ ...grid, current: 2, key: 'PageDown' })).toBe(9)
    })

    it('列表单列时上下键逐项移动', () => {
        expect(
            nextExplorerIndex({ count: 3, columns: 1, pageRows: 1, current: 0, key: 'ArrowDown' }),
        ).toBe(1)
        expect(
            nextExplorerIndex({ count: 3, columns: 1, pageRows: 1, current: 0, key: 'ArrowRight' }),
        ).toBeNull()
    })

    it('空列表与无变化时返回 null', () => {
        expect(nextExplorerIndex({ ...grid, count: 0, current: -1, key: 'ArrowDown' })).toBeNull()
        expect(nextExplorerIndex({ ...grid, current: 0, key: 'Home' })).toBeNull()
    })
})
