import { describe, expect, it } from 'vitest'
import { LruMap } from '../../../../../src/main/data/util/lru.ts'

describe('LruMap', () => {
    it('按条数上限淘汰最旧条目，get 命中刷新顺序', () => {
        const map = new LruMap<string, number>({ maxEntries: 2 })
        map.set('a', 1)
        map.set('b', 2)
        expect(map.get('a')).toBe(1)
        map.set('c', 3)
        expect([...map.keys()]).toEqual(['a', 'c'])
        expect(map.get('b')).toBeUndefined()
    })

    it('按字节上限淘汰，替换与删除正确维护字节计数', () => {
        const map = new LruMap<string, { bytes: number }>({
            maxBytes: 6,
            sizeOf: (value) => value.bytes,
        })
        map.set('a', { bytes: 4 })
        map.set('b', { bytes: 2 })
        map.set('c', { bytes: 3 })
        // 9 字节超限：淘汰最旧的 a，剩 b(2)+c(3)=5。
        expect([...map.keys()]).toEqual(['b', 'c'])

        map.set('b', { bytes: 1 })
        map.delete('c')
        map.set('d', { bytes: 5 })
        // 替换后 b(1) + d(5) = 6，刚好不淘汰。
        expect([...map.keys()]).toEqual(['b', 'd'])

        map.clear()
        map.set('e', { bytes: 5 })
        map.set('f', { bytes: 2 })
        // clear 必须归零累计字节，否则 7 字节会被误判为未超限。
        expect([...map.keys()]).toEqual(['f'])
    })

    it('配置 maxBytes 但缺少 sizeOf 时构造即抛错', () => {
        expect(() => new LruMap<string, number>({ maxBytes: 128 })).toThrow(TypeError)
    })
})
