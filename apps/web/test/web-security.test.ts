import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
    PayloadTooLargeError,
    accessTokenCookie,
    isJsonContentType,
    isLoopbackHost,
    isTrustedRequestOrigin,
    readBodyWithLimit,
    resolveAccessToken,
    securityHeaders,
    tokenFromCookie,
    tokensMatch,
    WEB_TOKEN_COOKIE,
} from '../src/lib/web-security'

/** 本机别名，避免测试文件重复字面量。 */
const LOCALHOST = 'localhost'

describe('Web 访问控制', () => {
    it('只把本机地址视为回环地址', () => {
        expect(isLoopbackHost('127.0.0.1')).toBe(true)
        expect(isLoopbackHost('::1')).toBe(true)
        expect(isLoopbackHost(LOCALHOST)).toBe(true)
        expect(isLoopbackHost('0.0.0.0')).toBe(false)
        expect(isLoopbackHost('192.168.1.5')).toBe(false)
    })

    it('非回环地址缺少显式令牌时拒绝启动', () => {
        expect(resolveAccessToken('127.0.0.1', undefined)).toBe('')
        expect(resolveAccessToken('127.0.0.1', '  ')).toBe('')
        expect(resolveAccessToken('0.0.0.0', 'seed')).toBe('seed')
        expect(() => resolveAccessToken('0.0.0.0', undefined)).toThrow(/PX_WEB_TOKEN/)
    })

    it('令牌比较要求完全一致', () => {
        expect(tokensMatch('abc', 'abc')).toBe(true)
        expect(tokensMatch('abc', 'abd')).toBe(false)
        expect(tokensMatch('abc', 'abcd')).toBe(false)
        expect(tokensMatch('abc', undefined)).toBe(false)
        expect(tokensMatch('', '')).toBe(false)
    })

    it('从 Cookie 中读取页面令牌', () => {
        const cookie = `theme=dark; ${WEB_TOKEN_COOKIE}=a%20b`
        expect(tokenFromCookie(cookie)).toBe('a b')
        expect(tokenFromCookie('theme=dark')).toBeUndefined()
        expect(tokenFromCookie(undefined)).toBeUndefined()
        expect(accessTokenCookie('t1')).toContain('SameSite=Strict')
        // 页面脚本读不到令牌：杜绝同源插件或注入脚本窃取引擎令牌。
        expect(accessTokenCookie('t1')).toContain('HttpOnly')
    })

    it('拒绝跨源与跨站请求', () => {
        expect(isTrustedRequestOrigin({ host: '127.0.0.1:8787' })).toBe(true)
        expect(
            isTrustedRequestOrigin({
                host: '127.0.0.1:8787',
                origin: 'http://127.0.0.1:8787',
                'sec-fetch-site': 'same-origin',
            }),
        ).toBe(true)
        expect(
            isTrustedRequestOrigin({
                host: '127.0.0.1:8787',
                origin: 'http://evil.example',
                'sec-fetch-site': 'cross-site',
            }),
        ).toBe(false)
        expect(
            isTrustedRequestOrigin({
                host: '127.0.0.1:8787',
                origin: 'http://127.0.0.1:5173',
            }),
        ).toBe(false)
        expect(
            isTrustedRequestOrigin({
                host: '127.0.0.1:8787',
                origin: 'null',
            }),
        ).toBe(false)
    })

    it('状态变更必须是 JSON 内容类型', () => {
        expect(isJsonContentType({ 'content-type': 'application/json; charset=utf-8' })).toBe(true)
        expect(isJsonContentType({ 'content-type': 'text/plain' })).toBe(false)
        expect(isJsonContentType({})).toBe(false)
    })

    it('生产模式的安全头禁止内联脚本', () => {
        const prod = securityHeaders(false)
        expect(prod['content-security-policy']).toContain("script-src 'self'")
        expect(prod['content-security-policy']).not.toContain("script-src 'self' 'unsafe-inline'")
        expect(prod['content-security-policy']).toContain("frame-ancestors 'none'")
        expect(prod['x-content-type-options']).toBe('nosniff')
        expect(prod['referrer-policy']).toBe('no-referrer')
        expect(prod['permissions-policy']).toContain('camera=()')
        const dev = securityHeaders(true)
        expect(dev['content-security-policy']).toContain('ws:')
    })

    it('请求体超过上限时抛出错误', async () => {
        const ok = await readBodyWithLimit(Readable.from([Buffer.from('{"a":1}')]), 32)
        expect(ok).toBe('{"a":1}')
        await expect(
            readBodyWithLimit(Readable.from([Buffer.alloc(64)]), 32),
        ).rejects.toBeInstanceOf(PayloadTooLargeError)
    })
})
