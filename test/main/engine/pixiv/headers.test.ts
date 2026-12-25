import { afterEach, describe, expect, it } from 'vitest'
import {
    configurePixivLanguage,
    pixivAppHeaders,
    pixivOAuthHeaders,
    pixivWebHeaders,
} from '../../../../src/main/domain/pixiv/headers.ts'

afterEach(() => {
    // 语言是模块级配置，用例之间必须复位，避免互相污染。
    configurePixivLanguage('zh-CN')
})

describe('Pixiv 请求头（PIXEZ 同款）', () => {
    it('Accept-Language 跟随界面语言并保持 PIXEZ 的大小写', () => {
        expect(pixivAppHeaders()['Accept-Language']).toBe('zh-CN')
        configurePixivLanguage('en-US')
        expect(pixivAppHeaders()['Accept-Language']).toBe('en-US')
        configurePixivLanguage('zh-CN')
        expect(pixivAppHeaders()['Accept-Language']).toBe('zh-CN')
    })

    it('未知语言回落到中文', () => {
        configurePixivLanguage('fr-FR')
        expect(pixivAppHeaders()['Accept-Language']).toBe('zh-CN')
    })

    it('API 客户端标识与 PIXEZ api_client.dart 一致', () => {
        const headers = pixivAppHeaders({ now: 1_700_000_000_000 })
        expect(headers).toMatchObject({
            'X-Client-Time': '2023-11-14T22:13:20+00:00',
            'User-Agent': 'PixivAndroidApp/5.0.155 (Android 10.0; Pixel C)',
            'App-OS': 'Android',
            'App-OS-Version': 'Android 10.0',
            'App-Version': '5.0.166',
        })
        expect(headers['X-Client-Hash']).toMatch(/^[0-9a-f]{32}$/)
    })

    it('OAuth 客户端标识与 PIXEZ oauth_client.dart 一致', () => {
        const headers = pixivOAuthHeaders({ now: 1_700_000_000_000 })
        expect(headers).toMatchObject({
            'X-Client-Time': '2023-11-14T22:13:20+00:00',
            'User-Agent': 'PixivAndroidApp/5.0.155 (Android 6.0; Pixel C)',
            'Accept-Language': 'zh-CN',
            'App-OS': 'Android',
            'App-OS-Version': 'Android 6.0',
            'App-Version': '5.0.166',
        })
        expect(headers['X-Client-Hash']).toBe(
            pixivAppHeaders({ now: 1_700_000_000_000 })['X-Client-Hash'],
        )
    })

    it('客户端标识与哈希与语言无关', () => {
        const zh = pixivAppHeaders({ now: 1_700_000_000_000 })
        configurePixivLanguage('en-US')
        const en = pixivAppHeaders({ now: 1_700_000_000_000 })
        expect(zh['X-Client-Hash']).toBe(en['X-Client-Hash'])
        expect(zh['User-Agent']).toBe(en['User-Agent'])
    })

    it('网页标签详情请求头使用浏览器 UA、JSON Accept 与站内 Referer', () => {
        const headers = pixivWebHeaders({ now: 1_700_000_000_000 })
        expect(headers).toMatchObject({
            'User-Agent': expect.stringContaining('Mozilla/5.0'),
            Accept: 'application/json',
            Referer: 'https://www.pixiv.net/',
            'Accept-Language': 'zh-CN',
        })
        expect(headers['X-Client-Hash']).toMatch(/^[0-9a-f]{32}$/)
    })
})
