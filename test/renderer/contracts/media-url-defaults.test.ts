import { describe, expect, it } from 'vitest'
import { signMediaUrl, verifyMediaUrl } from '../../../src/renderer/contracts/media-url'

/** 测试签名密钥。 */
const secret = 'media-secret'

/** 合法相册 ID。 */
const albumId = 'abcdef123456'

describe('媒体 URL 默认值契约', () => {
    it('默认 TTL 为 10 分钟，过期即拒绝', () => {
        const issuedAt = 2_000_000
        const url = signMediaUrl(secret, { kind: 'preview', albumId, seq: 1 }, undefined, issuedAt)
        expect(verifyMediaUrl(secret, url, issuedAt + 10 * 60_000 - 1)).not.toBeNull()
        expect(verifyMediaUrl(secret, url, issuedAt + 10 * 60_000 + 1)).toBeNull()
    })

    it('缩略图默认尺寸为 256', () => {
        const url = signMediaUrl(secret, { kind: 'thumb', albumId, seq: 1 })
        expect(url).toContain(`/media/thumb/${albumId}/1/256?`)
        expect(verifyMediaUrl(secret, url)).toEqual({
            kind: 'thumb',
            albumId,
            seq: 1,
            size: 256,
        })
    })
})
