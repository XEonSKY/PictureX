import { describe, expect, it } from 'vitest'
import { decodeThumbPayload, thumbCacheKey } from '../../../src/main/protocols/thumb-cache.ts'

describe('thumbCacheKey', () => {
    it('包含 pack 版本，使 GC 重写后旧键失效', () => {
        const before = thumbCacheKey('a'.repeat(12), 3, 256, '1024:1')
        const after = thumbCacheKey('a'.repeat(12), 3, 256, '1024:2')
        expect(before).not.toBe(after)
        expect(before).toBe('aaaaaaaaaaaa:3:256:1024:1')
    })

    it('还原引擎返回的原始字节', () => {
        const jpeg = Buffer.from('same-bytes')
        expect(decodeThumbPayload({ bytes: new Uint8Array(jpeg) }).equals(jpeg)).toBe(true)
    })

    it('没有字节时返回空 Buffer', () => {
        expect(decodeThumbPayload({ bytes: null }).length).toBe(0)
    })

    it('相同版本得到相同缓存键', () => {
        expect(thumbCacheKey('a'.repeat(12), 3, 256, '8-12')).toBe(
            thumbCacheKey('a'.repeat(12), 3, 256, '8-12'),
        )
    })
})
