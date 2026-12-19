import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
    exchangeAuthorizationCode,
    exchangeRefreshToken,
} from '../../../../src/main/engine/pixiv/credentials.ts'
import {
    buildPixivLoginUrl,
    generatePixivCodeVerifier,
    pixivCodeChallenge,
    pixivOAuthClientId,
    pixivOAuthClientSecret,
    pixivOAuthRedirectUri,
} from '../../../../src/main/engine/pixiv/oauth.ts'

/** 构造 JSON 响应。 */
function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    })
}

describe('Pixiv OAuth（PIXEZ 同款方案）', () => {
    it('使用 PIXEZ 内置的公开客户端凭据与回调地址', () => {
        expect(pixivOAuthClientId).toBe('MOBrBDS8blbauoSck0ZfDbtuzpyT')
        expect(pixivOAuthClientSecret).toBe('lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj')
        expect(pixivOAuthRedirectUri).toBe(
            'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback',
        )
    })

    it('PKCE verifier 为 128 位固定字符集，challenge 为去填充 base64url', () => {
        const verifier = generatePixivCodeVerifier()
        expect(verifier).toHaveLength(128)
        expect(verifier).toMatch(/^[A-Za-z0-9._~-]{128}$/)
        expect(generatePixivCodeVerifier()).not.toBe(verifier)
        // RFC 7636 附录 B 的已知向量。
        expect(pixivCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
            'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        )
        expect(pixivCodeChallenge(verifier)).toBe(
            createHash('sha256').update(verifier, 'ascii').digest('base64url'),
        )
    })

    it('登录地址与 PIXEZ generateWebviewUrl 一致，不附加额外 query', () => {
        expect(buildPixivLoginUrl('CHALLENGE')).toBe(
            'https://app-api.pixiv.net/web/v1/login?code_challenge=CHALLENGE&code_challenge_method=S256&client=pixiv-android',
        )
    })

    it('刷新令牌请求字段与头完全对齐 PIXEZ', async () => {
        let headers: Record<string, string> = {}
        let body = ''
        await exchangeRefreshToken(
            'refresh-token',
            (async (_input: string | URL | Request, init?: RequestInit) => {
                headers = (init?.headers ?? {}) as Record<string, string>
                body = typeof init?.body === 'string' ? init.body : ''
                return jsonResponse({
                    response: {
                        access_token: 'a',
                        refresh_token: 'r',
                        expires_in: 3600,
                        user: { id: '1', name: 'n' },
                    },
                })
            }) as typeof fetch,
            1_700_000_000_000,
        )
        const params = new URLSearchParams(body)
        expect([...params.keys()]).toEqual([
            'client_id',
            'client_secret',
            'grant_type',
            'refresh_token',
            'include_policy',
        ])
        expect(params.get('client_id')).toBe(pixivOAuthClientId)
        expect(params.get('client_secret')).toBe(pixivOAuthClientSecret)
        expect(params.get('grant_type')).toBe('refresh_token')
        expect(params.get('refresh_token')).toBe('refresh-token')
        expect(params.get('include_policy')).toBe('true')
        expect(body).not.toContain('get_secure_url')
        expect(headers).toMatchObject({
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'PixivAndroidApp/5.0.155 (Android 6.0; Pixel C)',
            'Accept-Language': 'zh-CN',
            'App-OS': 'Android',
            'App-OS-Version': 'Android 6.0',
            'App-Version': '5.0.166',
        })
    })

    it('授权码换令牌请求字段与头完全对齐 PIXEZ code2Token', async () => {
        let headers: Record<string, string> = {}
        let body = ''
        await exchangeAuthorizationCode(
            'code-1',
            'verifier-1',
            (async (_input: string | URL | Request, init?: RequestInit) => {
                headers = (init?.headers ?? {}) as Record<string, string>
                body = typeof init?.body === 'string' ? init.body : ''
                return jsonResponse({
                    response: { access_token: 'a', refresh_token: 'r', expires_in: 3600 },
                })
            }) as typeof fetch,
            1_700_000_000_000,
        )
        const params = new URLSearchParams(body)
        expect([...params.keys()]).toEqual([
            'code',
            'redirect_uri',
            'grant_type',
            'include_policy',
            'client_id',
            'code_verifier',
            'client_secret',
        ])
        expect(params.get('code')).toBe('code-1')
        expect(params.get('redirect_uri')).toBe(pixivOAuthRedirectUri)
        expect(params.get('grant_type')).toBe('authorization_code')
        expect(params.get('include_policy')).toBe('true')
        expect(params.get('client_id')).toBe(pixivOAuthClientId)
        expect(params.get('code_verifier')).toBe('verifier-1')
        expect(params.get('client_secret')).toBe(pixivOAuthClientSecret)
        expect(headers['User-Agent']).toBe('PixivAndroidApp/5.0.155 (Android 6.0; Pixel C)')
    })
})
