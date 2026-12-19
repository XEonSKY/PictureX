import { describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import { signMediaUrl, verifyMediaUrl } from '../../../../../src/renderer/contracts/signing'

const secret = 'engine-secret'
const albumId = '0a1b2c3d4e5f'

describe('媒体协议签名', () => {
    it('生成并校验缩略图与原图 URL', () => {
        const thumb = signMediaUrl(secret, { kind: 'thumb', albumId, seq: 1, size: 256 }, 1000, 100)
        expect(thumb).toContain('pxasset://media/thumb/')
        expect(verifyMediaUrl(secret, thumb, 200)).toEqual({
            kind: 'thumb',
            albumId,
            seq: 1,
            size: 256,
        })

        const original = signMediaUrl(secret, { kind: 'original', albumId, seq: 2 }, 1000, 100)
        expect(verifyMediaUrl(secret, original, 200)).toEqual({
            kind: 'original',
            albumId,
            seq: 2,
            size: null,
        })
    })

    it('拒绝伪造签名、过期与路径穿越', () => {
        const url = signMediaUrl(secret, { kind: 'thumb', albumId, seq: 1, size: 128 }, 1000, 100)
        const tampered = url.replace('sig=', 'sig=00')
        expect(verifyMediaUrl(secret, tampered, 200)).toBeNull()
        expect(verifyMediaUrl('other-secret', url, 200)).toBeNull()
        expect(verifyMediaUrl(secret, url, 2000)).toBeNull()

        const forged = url.replace(albumId, '../../etc')
        expect(verifyMediaUrl(secret, forged, 200)).toBeNull()
        expect(verifyMediaUrl(secret, 'https://example.com/x', 200)).toBeNull()
    })

    it('签名只覆盖声明字段', () => {
        const url = signMediaUrl(secret, { kind: 'thumb', albumId, seq: 3, size: 512 }, 1000, 100)
        const parsed = new URL(url)
        const payload = `thumb:${albumId}:3:512:${parsed.searchParams.get('exp') ?? ''}`
        const expected = createHmac('sha256', secret).update(payload).digest('hex')
        expect(parsed.searchParams.get('sig')).toBe(expected)
    })

    it('参数非法时拒绝生成', () => {
        expect(() => signMediaUrl(secret, { kind: 'thumb', albumId: 'bad', seq: 1 })).toThrow(
            RangeError,
        )
        expect(() => signMediaUrl(secret, { kind: 'thumb', albumId, seq: 0 })).toThrow(RangeError)
    })
})
