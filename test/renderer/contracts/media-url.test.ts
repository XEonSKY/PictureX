import { describe, expect, it } from 'vitest'
import { signMediaUrl, verifyMediaUrl } from '../../../src/renderer/contracts/media-url.ts'

/** 测试用签名密钥。 */
const secret = 'test-secret'

/** 测试用相册 ID。 */
const albumId = 'abcdef123456'

describe('媒体地址', () => {
    it('缩略图带尺寸档位并能还原', () => {
        const url = signMediaUrl(
            secret,
            { kind: 'thumb', albumId, seq: 7, size: 256 },
            60_000,
            1_000_000,
        )
        expect(url).toContain(`/media/thumb/${albumId}/7/256`)
        expect(verifyMediaUrl(secret, url, 1_000_100)).toEqual({
            kind: 'thumb',
            albumId,
            seq: 7,
            size: 256,
        })
    })

    it('原图与预览都使用 full 段且 size 为 null', () => {
        const original = signMediaUrl(
            secret,
            { kind: 'original', albumId, seq: 7 },
            60_000,
            1_000_000,
        )
        const preview = signMediaUrl(
            secret,
            { kind: 'preview', albumId, seq: 7 },
            60_000,
            1_000_000,
        )
        expect(original).toContain(`/media/original/${albumId}/7/full`)
        expect(preview).toContain(`/media/preview/${albumId}/7/full`)
        expect(verifyMediaUrl(secret, original, 1_000_100)).toEqual({
            kind: 'original',
            albumId,
            seq: 7,
            size: null,
        })
        expect(verifyMediaUrl(secret, preview, 1_000_100)).toEqual({
            kind: 'preview',
            albumId,
            seq: 7,
            size: null,
        })
    })

    it('三种地址的签名互不通用', () => {
        const now = 1_000_100
        const original = signMediaUrl(
            secret,
            { kind: 'original', albumId, seq: 7 },
            60_000,
            1_000_000,
        )
        const preview = signMediaUrl(
            secret,
            { kind: 'preview', albumId, seq: 7 },
            60_000,
            1_000_000,
        )
        const thumb = signMediaUrl(
            secret,
            { kind: 'thumb', albumId, seq: 7, size: 256 },
            60_000,
            1_000_000,
        )
        expect(verifyMediaUrl(secret, original.replace('/original/', '/preview/'), now)).toBeNull()
        expect(verifyMediaUrl(secret, preview.replace('/preview/', '/original/'), now)).toBeNull()
        expect(verifyMediaUrl(secret, preview.replace('/preview/', '/thumb/'), now)).toBeNull()
        expect(verifyMediaUrl(secret, thumb.replace('/thumb/', '/preview/'), now)).toBeNull()
    })

    it('过期、篡改与错误密钥均被拒绝', () => {
        const url = signMediaUrl(secret, { kind: 'preview', albumId, seq: 7 }, 60_000, 1_000_000)
        expect(verifyMediaUrl(secret, url, 1_070_000)).toBeNull()
        expect(verifyMediaUrl('other', url, 1_000_100)).toBeNull()
        expect(
            verifyMediaUrl(secret, url.replace('exp=1060000', 'exp=9999999'), 1_000_100),
        ).toBeNull()
    })

    it('拒绝非法相册与序号', () => {
        expect(() => signMediaUrl(secret, { kind: 'preview', albumId: 'XYZ', seq: 1 })).toThrow(
            RangeError,
        )
        expect(() => signMediaUrl(secret, { kind: 'preview', albumId, seq: 0 })).toThrow(RangeError)
    })
})
