import { afterEach, describe, expect, it } from 'vitest'
import { configurePixivLanguage, pixivAppHeaders } from '../../src/backend/headers.ts'

afterEach(() => {
    // 语言是模块级配置，用例之间必须复位，避免互相污染。
    configurePixivLanguage('zh-CN')
})

describe('Pixiv 请求头', () => {
    it('Accept-Language 跟随界面语言', () => {
        expect(pixivAppHeaders()['Accept-Language']).toBe('zh-cn')
        configurePixivLanguage('en-US')
        expect(pixivAppHeaders()['Accept-Language']).toBe('en-us')
        configurePixivLanguage('zh-CN')
        expect(pixivAppHeaders()['Accept-Language']).toBe('zh-cn')
    })

    it('未知语言回落到中文', () => {
        configurePixivLanguage('fr-FR')
        expect(pixivAppHeaders()['Accept-Language']).toBe('zh-cn')
    })

    it('客户端标识与哈希与语言无关', () => {
        const zh = pixivAppHeaders({ now: 1_700_000_000_000 })
        configurePixivLanguage('en-US')
        const en = pixivAppHeaders({ now: 1_700_000_000_000 })
        expect(zh['X-Client-Hash']).toBe(en['X-Client-Hash'])
        expect(zh['User-Agent']).toBe(en['User-Agent'])
        expect(zh['X-Client-Time']).toBe('2023-11-14T22:13:20+00:00')
    })
})
