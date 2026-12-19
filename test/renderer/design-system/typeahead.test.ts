import { describe, expect, it } from 'vitest'
import {
    createTypeaheadState,
    resolveTypeahead,
} from '../../../src/renderer/design-system/typeahead.ts'
import type { TypeaheadState } from '../../../src/renderer/design-system/typeahead.ts'

describe('resolveTypeahead', () => {
    it('单字符匹配首个以该字开头的选项', () => {
        const state = createTypeaheadState()
        expect(resolveTypeahead(['全部', '收藏', '回收站'], '回', state, 0)).toBe(2)
    })

    it('1 秒内连输拼接为前缀', () => {
        const state = createTypeaheadState()
        expect(resolveTypeahead(['Apple', 'Apricot', 'Banana'], 'a', state, 0)).toBe(0)
        expect(resolveTypeahead(['Apple', 'Apricot', 'Banana'], 'p', state, 500)).toBe(0)
        expect(resolveTypeahead(['Apple', 'Apricot', 'Banana'], 'r', state, 800)).toBe(1)
    })

    it('超过有效期后重新开始缓冲', () => {
        const state: TypeaheadState = { buffer: 'ap', at: 0 }
        expect(resolveTypeahead(['Apple', 'Apricot', 'Banana'], 'b', state, 1001)).toBe(2)
        expect(state.buffer).toBe('b')
    })

    it('从当前项之后环绕查找并跳过禁用项', () => {
        const state = createTypeaheadState()
        const labels = ['Tag', 'Todo', 'Trash', 'Tomato']
        expect(resolveTypeahead(labels, 't', state, 0, { from: 1 })).toBe(2)
        expect(
            resolveTypeahead(labels, 't', createTypeaheadState(), 0, {
                from: 1,
                disabled: [false, false, true, false],
            }),
        ).toBe(3)
    })
})
