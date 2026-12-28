import { describe, expect, it } from 'vitest'
import { PathMetaCache } from '../../../../src/main/data/util/path-meta-cache.ts'

describe('PathMetaCache', () => {
    it('TTL 内命中，过期后失效，并支持按路径前缀主动失效', () => {
        let now = 1000
        const cache = new PathMetaCache<{ size: number }>({ maxEntries: 2, ttlMs: 100 }, () => now)
        cache.set('C:/a/pack\\0x', { size: 1 })
        cache.set('C:/b/pack\\0x', { size: 2 })
        expect(cache.get('C:/a/pack\\0x')?.size).toBe(1)
        now += 101
        expect(cache.get('C:/a/pack\\0x')).toBeUndefined()
        cache.set('C:/a/pack\\0x', { size: 3 }, now)
        cache.invalidate('C:/a/')
        expect(cache.size).toBe(1)
        cache.set('C:/c/pack\\0x', { size: 4 }, now)
        cache.set('C:/d/pack\\0x', { size: 5 }, now)
        expect(cache.size).toBe(2)
    })
})
