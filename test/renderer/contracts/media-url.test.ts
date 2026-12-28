import { describe, expect, it } from 'vitest'
import { signMediaUrl, verifyMediaUrl } from '../../../src/renderer/contracts/media-url.ts'

const secret = '0123456789abcdef0123456789abcdef'
const now = 1_800_000_000_000

describe('媒体 URL 内容版本', () => {
    it('rev 纳入签名并在 URL 中回传，篡改 rev 会被拒绝', () => {
        const url = signMediaUrl(
            secret,
            { kind: 'thumb', albumId: 2, seq: 9, size: 256, rev: 'abc-123' },
            60_000,
            now,
        )
        expect(url).toContain('rev=abc-123')
        expect(verifyMediaUrl(secret, url, now + 1)).toEqual({
            kind: 'thumb',
            albumId: 2,
            seq: 9,
            size: 256,
            rev: 'abc-123',
        })
        expect(
            verifyMediaUrl(secret, url.replace('rev=abc-123', 'rev=abc-124'), now + 1),
        ).toBeNull()
    })

    it('无 rev 的旧 URL 继续有效', () => {
        const url = signMediaUrl(secret, { kind: 'original', albumId: 1, seq: 3 }, 60_000, now)
        expect(verifyMediaUrl(secret, url, now + 1)).toMatchObject({
            kind: 'original',
            albumId: 1,
            seq: 3,
            rev: null,
        })
    })
})
