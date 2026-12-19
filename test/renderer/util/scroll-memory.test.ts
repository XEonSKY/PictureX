import { beforeEach, describe, expect, it } from 'vitest'
import {
    clearScrollMemory,
    createScrollMemory,
    forgetScroll,
    recallScroll,
    rememberScroll,
} from '../../../src/renderer/util/scroll-memory.ts'

/** 用普通对象模拟滚动容器：只要 scrollTop 可读写即可。 */
function target(scrollTop = 0): { scrollTop: number } {
    return { scrollTop }
}

describe('滚动位置记忆', () => {
    beforeEach(() => {
        clearScrollMemory()
    })

    it('按 key 分别记录位置，非法值与 0 不进表', () => {
        rememberScroll('author:1', 480.8)
        rememberScroll('tag:风景', 120)
        expect(recallScroll('author:1')).toBe(480)
        expect(recallScroll('tag:风景')).toBe(120)
        expect(recallScroll('missing')).toBe(0)

        rememberScroll('author:1', Number.NaN)
        rememberScroll('author:1', -20)
        expect(recallScroll('author:1')).toBe(480)

        // 回到顶部等价于没有记录，顺手把旧位置清掉。
        rememberScroll('author:1', 0)
        expect(recallScroll('author:1')).toBe(0)
    })

    it('可以只丢弃一个键，也可以整体清空', () => {
        rememberScroll('a', 10)
        rememberScroll('b', 20)
        forgetScroll('a')
        expect(recallScroll('a')).toBe(0)
        expect(recallScroll('b')).toBe(20)

        clearScrollMemory()
        expect(recallScroll('b')).toBe(0)
    })

    it('句柄保存当前容器位置，并在键变化后读写各自的记录', () => {
        let key = 'author:1'
        const node = target(300)
        const memory = createScrollMemory({
            key: () => key,
            scroller: () => node,
            frames: 0,
        })

        memory.save()
        expect(recallScroll('author:1')).toBe(300)

        key = 'author:2'
        node.scrollTop = 0
        memory.restore()
        expect(node.scrollTop).toBe(0)

        key = 'author:1'
        memory.restore()
        expect(node.scrollTop).toBe(300)
    })

    it('容器尚未渲染时恢复不做任何事', () => {
        rememberScroll('series:9', 640)
        let node: { scrollTop: number } | null = null
        const memory = createScrollMemory({
            key: () => 'series:9',
            scroller: () => node,
            frames: 0,
        })
        memory.restore()
        node = target(0)
        memory.restore()
        expect(node.scrollTop).toBe(640)
    })
})
