import { describe, expect, it } from 'vitest'
import { prefetchMarginScreens } from '../../../../src/renderer/util/asset-grid/use-asset-collection-layout'

describe('预取余量与低资源模式', () => {
    it('低资源模式收窄预取提前量，减少滚动时的后台请求', () => {
        expect(prefetchMarginScreens(false)).toBe(2.5)
        expect(prefetchMarginScreens(true)).toBe(1.25)
        expect(prefetchMarginScreens(true)).toBeLessThan(prefetchMarginScreens(false))
    })
})
