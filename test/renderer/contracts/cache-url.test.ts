import { describe, expect, it } from 'vitest'
import { signCacheUrl, verifyCacheUrl } from '../../../src/renderer/contracts/cache-url.ts'

const secret = 'test-secret'

describe('缓存地址', () => {
    it('生成的地址可被校验还原', () => {
        const url = signCacheUrl(secret, 'abc-123.jpg')
        expect(verifyCacheUrl(secret, url)).toBe('abc-123.jpg')
    })

    it('过期、篡改与错误密钥均被拒绝', () => {
        const url = signCacheUrl(secret, 'abc.jpg', 1000, 1_000_000)
        expect(verifyCacheUrl(secret, url, 1_001_100)).toBeNull()
        expect(verifyCacheUrl('other', url, 1_000_100)).toBeNull()
        expect(verifyCacheUrl(secret, url.replace('abc.jpg', 'evil.jpg'), 1_000_100)).toBeNull()
    })

    it('拒绝路径穿越与单点键', () => {
        expect(() => signCacheUrl(secret, '..')).toThrow()
        expect(() => signCacheUrl(secret, '../a.jpg')).toThrow()
        expect(
            verifyCacheUrl(secret, signCacheUrl(secret, 'a.jpg').replace('/a.jpg', '/..')),
        ).toBeNull()
    })

    it('支持带分区前缀的缓存键', () => {
        const url = signCacheUrl(secret, 'thumb/abc-123.jpg')
        expect(verifyCacheUrl(secret, url)).toBe('thumb/abc-123.jpg')
    })

    it('拒绝未知分区前缀与多层路径', () => {
        expect(
            verifyCacheUrl(
                secret,
                signCacheUrl(secret, 'thumb/a.jpg').replace('/thumb/', '/evil/'),
            ),
        ).toBeNull()
        expect(() => signCacheUrl(secret, 'thumb/sub/a.jpg')).toThrow()
    })
})
