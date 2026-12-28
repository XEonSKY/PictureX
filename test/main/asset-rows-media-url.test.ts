import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildMediaUrl, invalidateMediaUrlCacheForAsset } from '../../src/main/asset-rows.ts'

const secret = '0123456789abcdef0123456789abcdef'

afterEach(() => {
    vi.useRealTimers()
})

describe('媒体 URL 缓存精准失效', () => {
    it('带 rev 的缩略图键按 albumId/seq 命中并只失效目标资产', () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-28T00:00:00.000Z'))
        const targetThumb = buildMediaUrl(secret, 1, 5, 'thumb', 256, 'rev-1')
        const otherThumb = buildMediaUrl(secret, 2, 3, 'thumb', 256, 'rev-1')
        const targetOriginal = buildMediaUrl(secret, 1, 5, 'original')

        vi.setSystemTime(new Date('2026-12-28T00:00:01.000Z'))
        invalidateMediaUrlCacheForAsset(1, 5)

        expect(buildMediaUrl(secret, 1, 5, 'thumb', 256, 'rev-1')).not.toBe(targetThumb)
        expect(buildMediaUrl(secret, 1, 5, 'original')).not.toBe(targetOriginal)
        expect(buildMediaUrl(secret, 2, 3, 'thumb', 256, 'rev-1')).toBe(otherThumb)
    })
})
