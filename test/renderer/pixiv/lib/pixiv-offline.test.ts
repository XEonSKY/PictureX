import { afterEach, describe, expect, it } from 'vitest'
import {
    isPixivLocalMode,
    setPixivOfflineMode,
    usePixivOfflineMode,
} from '../../../../src/renderer/pixiv/lib/pixiv-offline'

describe('isPixivLocalMode', () => {
    it('明确选择本地时是本地模式', () => {
        expect(isPixivLocalMode('local', true)).toBe(true)
        expect(isPixivLocalMode('local', false)).toBe(true)
    })

    it('在线来源但未登录时仍按本地模式处理', () => {
        expect(isPixivLocalMode('online', false)).toBe(true)
    })

    it('在线来源且已登录时不是本地模式', () => {
        expect(isPixivLocalMode('online', true)).toBe(false)
    })
})

describe('本地模式开关', () => {
    afterEach(() => {
        setPixivOfflineMode(false)
    })

    it('全局开关可读可写', () => {
        const offline = usePixivOfflineMode()
        expect(offline.value).toBe(false)
        setPixivOfflineMode(true)
        expect(offline.value).toBe(true)
    })
})
