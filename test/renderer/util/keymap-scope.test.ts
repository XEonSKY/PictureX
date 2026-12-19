import { describe, expect, it, vi } from 'vitest'
import { KeymapScopeStack } from '../../../src/renderer/util/keymap-scope.ts'

/** 构造一个只带 key 与 defaultPrevented 的键盘事件。 */
function keyEvent(key: string): KeyboardEvent {
    return { key, defaultPrevented: false } as KeyboardEvent
}

describe('KeymapScopeStack', () => {
    it('顶层优先：上层消费后不再向下传递', () => {
        const stack = new KeymapScopeStack()
        const lower = vi.fn(() => false)
        const upper = vi.fn(() => true)
        stack.push(lower)
        stack.push(upper)

        expect(stack.dispatch(keyEvent('a'))).toBe(true)
        expect(upper).toHaveBeenCalledTimes(1)
        expect(lower).not.toHaveBeenCalled()
    })

    it('Esc 只交给最上层，即使它不处理也不下传', () => {
        const stack = new KeymapScopeStack()
        const lower = vi.fn(() => true)
        const upper = vi.fn(() => false)
        stack.push(lower)
        stack.push(upper)

        expect(stack.dispatch(keyEvent('Escape'))).toBe(false)
        expect(upper).toHaveBeenCalledTimes(1)
        expect(lower).not.toHaveBeenCalled()
    })

    it('普通按键在未消费时继续向下冒泡', () => {
        const stack = new KeymapScopeStack()
        const lower = vi.fn(() => true)
        const upper = vi.fn(() => false)
        stack.push(lower)
        stack.push(upper)

        expect(stack.dispatch(keyEvent('ArrowLeft'))).toBe(true)
        expect(lower).toHaveBeenCalledTimes(1)
    })

    it('清理函数按记录移除作用域，且可重复调用', () => {
        const stack = new KeymapScopeStack()
        const first = vi.fn(() => false)
        const second = vi.fn(() => true)
        stack.push(first)
        const release = stack.push(second)

        release()
        release()
        expect(stack.size).toBe(1)
        expect(stack.dispatch(keyEvent('a'))).toBe(false)
        expect(second).not.toHaveBeenCalled()
    })

    it('pop 返回栈顶处理器并恢复下一层', () => {
        const stack = new KeymapScopeStack()
        const lower = vi.fn(() => true)
        stack.push(lower)
        stack.push(() => false)

        expect(stack.pop()).not.toBeNull()
        expect(stack.dispatch(keyEvent('Enter'))).toBe(true)
        expect(lower).toHaveBeenCalledTimes(1)
    })
})
