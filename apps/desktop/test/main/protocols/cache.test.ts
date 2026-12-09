import { describe, expect, it } from 'vitest'
import { signCacheUrl, verifyCacheUrl } from '@picturex/contracts/signing'
import { parseProfileCacheKey } from '@picturex/plugin-pixiv/backend/profile-pack'

const secret = 'test-secret'

describe('pxcache 资料图片 pack 键', () => {
    it('签名后能校验并拆出头像/封面种类与缓存键', () => {
        const key = 'profile/avatar/0123456789abcdef0123456789abcdef'
        const url = signCacheUrl(secret, key, 60_000)
        const verified = verifyCacheUrl(secret, url)
        expect(verified).toBe(key)
        expect(parseProfileCacheKey(verified as string)).toEqual({
            kind: 'avatar',
            cacheKey: '0123456789abcdef0123456789abcdef',
        })
    })

    it('封面路径同样被允许', () => {
        const key = 'profile/cover/abcdef'
        expect(verifyCacheUrl(secret, signCacheUrl(secret, key))).toBe(key)
    })

    it('拒绝未列入白名单的 profile 子目录与更深路径', () => {
        expect(parseProfileCacheKey('profile/other/abcdef')).toBeNull()
        expect(parseProfileCacheKey('profile/avatar/a/b')).toBeNull()
        expect(() => signCacheUrl(secret, 'profile/other/abcdef')).toThrow()
        expect(() => signCacheUrl(secret, 'profile/avatar/a/b')).toThrow()
    })

    it('缩略图 pack 键也被识别，普通单文件保持原语义', () => {
        expect(parseProfileCacheKey('thumb/a.jpg')).toEqual({ kind: 'thumb', cacheKey: 'a.jpg' })
        expect(parseProfileCacheKey('thumb/')).toBeNull()
        expect(parseProfileCacheKey('abc.jpg')).toBeNull()
    })
})
