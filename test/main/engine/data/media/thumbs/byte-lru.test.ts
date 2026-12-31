import { afterEach, describe, expect, it } from 'vitest'
import {
    clearThumbByteCache,
    getCachedThumbBytes,
    invalidateThumbBytes,
    rememberThumbBytes,
    thumbByteCacheStats,
} from '../../../../../../src/main/data/media/thumbs/byte-lru.ts'

afterEach(() => {
    clearThumbByteCache()
})

describe('缩略图字节 LRU 兜底', () => {
    it('按缓存根/相册/资产/档位存取并支持精确与整根失效', () => {
        rememberThumbBytes('/cache', 1, 2, 540, 'rev-a', Buffer.from('a'))
        rememberThumbBytes('/cache', 1, 3, 540, 'rev-b', Buffer.from('b'))
        expect(getCachedThumbBytes('/cache', 1, 2, 540)?.data.toString()).toBe('a')

        invalidateThumbBytes('/cache', 1, 2, 540)
        expect(getCachedThumbBytes('/cache', 1, 2, 540)).toBeNull()
        expect(getCachedThumbBytes('/cache', 1, 3, 540)).not.toBeNull()

        invalidateThumbBytes('/cache', 1)
        expect(getCachedThumbBytes('/cache', 1, 3, 540)).toBeNull()
    })

    it('总字节不超过 32MB 且优先淘汰最旧条目', () => {
        for (let index = 0; index < 33; index += 1) {
            rememberThumbBytes(
                '/cache',
                1,
                index + 1,
                540,
                `r-${String(index)}`,
                Buffer.alloc(1024 * 1024),
            )
        }
        const stats = thumbByteCacheStats()
        expect(stats.bytes).toBeLessThanOrEqual(32 * 1024 * 1024)
        expect(stats.entries).toBeLessThan(33)
        expect(getCachedThumbBytes('/cache', 1, 1, 540)).toBeNull()
        expect(getCachedThumbBytes('/cache', 1, 33, 540)).not.toBeNull()
    })
})
