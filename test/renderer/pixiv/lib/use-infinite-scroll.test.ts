import { describe, expect, it } from 'vitest'
import { isNearScrollBottom } from '../../../../src/renderer/pixiv/lib/use-infinite-scroll'

describe('isNearScrollBottom', () => {
    it('距底部小于阈值时触发', () => {
        expect(isNearScrollBottom({ scrollTop: 700, scrollHeight: 2000, clientHeight: 1000 })).toBe(
            true,
        )
    })

    it('距底部恰好等于阈值时触发', () => {
        expect(
            isNearScrollBottom({ scrollTop: 700, scrollHeight: 2000, clientHeight: 1000 }, 300),
        ).toBe(true)
    })

    it('距底部大于阈值时不触发', () => {
        expect(isNearScrollBottom({ scrollTop: 699, scrollHeight: 2000, clientHeight: 1000 })).toBe(
            false,
        )
    })

    it('内容不足一屏时视为接近底部', () => {
        expect(isNearScrollBottom({ scrollTop: 0, scrollHeight: 240, clientHeight: 600 })).toBe(
            true,
        )
    })
})
