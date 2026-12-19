import { describe, expect, it } from 'vitest'
import { matchesPixivState, readPixivCallbackCode } from '../../../src/main/pixiv/auth-callback.ts'

describe('Pixiv OAuth 回调解析', () => {
    it('解析 pixiv://account/login 回调的 code，并允许缺失 state', () => {
        expect(readPixivCallbackCode('pixiv://account/login?code=abc123&via=login')).toEqual({
            code: 'abc123',
            state: '',
        })
        expect(matchesPixivState('', 'session-state')).toBe(true)
    })

    it('兼容 HTTPS 回调并保留回传的 state', () => {
        const url = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback?code=xyz&state=s1'
        expect(readPixivCallbackCode(url)).toEqual({ code: 'xyz', state: 's1' })
        expect(matchesPixivState('s1', 's1')).toBe(true)
        expect(matchesPixivState('s2', 's1')).toBe(false)
    })

    it('忽略非回调地址与缺少 code 的地址', () => {
        expect(readPixivCallbackCode('https://www.pixiv.net/')).toBeNull()
        expect(readPixivCallbackCode('pixiv://account/login?via=login')).toBeNull()
        expect(readPixivCallbackCode('javascript:alert(1)')).toBeNull()
    })
})
