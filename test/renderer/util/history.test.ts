import { describe, expect, it, vi } from 'vitest'
import {
    canGoBack,
    canGoForward,
    configureHistory,
    goBack,
    goForward,
    initHistory,
    pushHistory,
    registerHistoryInterceptor,
} from '../../../src/renderer/util/history'

describe('导航历史', () => {
    it('按视图前进后退，且从中间跳转截断前进分支', () => {
        const apply = vi.fn()
        configureHistory(apply)
        registerHistoryInterceptor(() => false)
        initHistory('dashboard')
        pushHistory('albums')
        pushHistory('pixiv')
        expect(canGoBack()).toBe(true)
        expect(canGoForward()).toBe(false)

        expect(goBack()).toBe(true)
        expect(apply).toHaveBeenLastCalledWith('albums')
        expect(canGoForward()).toBe(true)

        pushHistory('settings')
        expect(canGoForward()).toBe(false)
        expect(goBack()).toBe(true)
        expect(apply).toHaveBeenLastCalledWith('albums')
    })

    it('页面拦截优先于视图回放', () => {
        const apply = vi.fn()
        configureHistory(apply)
        initHistory('dashboard')
        pushHistory('albums')
        const unregister = registerHistoryInterceptor(() => true)
        expect(goBack()).toBe(true)
        expect(apply).not.toHaveBeenCalled()
        unregister()
        expect(goBack()).toBe(true)
        expect(apply).toHaveBeenLastCalledWith('dashboard')
    })

    it('应用历史回调抛错后仍可继续记录历史', () => {
        const apply = vi.fn(() => {
            throw new Error('switch failed')
        })
        configureHistory(apply)
        registerHistoryInterceptor(() => false)
        initHistory('dashboard')
        pushHistory('albums')
        expect(() => goBack()).toThrow('switch failed')
        // replaying 必须复位：否则这次 push 会被静默忽略，返回后栈里仍停在上一条。
        pushHistory('settings')
        expect(canGoForward()).toBe(false)
        expect(() => goBack()).toThrow('switch failed')
    })

    it('栈底与栈顶不越界', () => {
        const apply = vi.fn()
        configureHistory(apply)
        registerHistoryInterceptor(() => false)
        initHistory('dashboard')
        expect(goBack()).toBe(false)
        expect(goForward()).toBe(false)
    })
})
