import { describe, expect, it } from 'vitest'
import {
    resolveThumbSizeGroup,
    strictTierFor,
    thumbSizeGroups,
} from '../../../../src/renderer/util/asset-grid/thumb-groups'

describe('resolveThumbSizeGroup', () => {
    it('矩阵缩放 50% 强制最小档，不做升级', () => {
        const group = resolveThumbSizeGroup({
            layout: 'grid',
            cssWidth: 64,
            devicePixelRatio: 2,
            forceTiny: true,
        })
        expect(group.key).toBe('tiny')
        expect(group.base).toBe(64)
        expect(group.idle).toBe(64)
    })

    it('按物理像素需求归档', () => {
        expect(
            resolveThumbSizeGroup({
                layout: 'list',
                cssWidth: 40,
                devicePixelRatio: 2,
                forceTiny: false,
            }).key,
        ).toBe('tiny')
        expect(
            resolveThumbSizeGroup({
                layout: 'masonry',
                cssWidth: 260,
                devicePixelRatio: 1.5,
                forceTiny: false,
            }).key,
        ).toBe('medium')
        expect(
            resolveThumbSizeGroup({
                layout: 'grid',
                cssWidth: 384,
                devicePixelRatio: 2,
                forceTiny: false,
            }).key,
        ).toBe('large')
        expect(
            resolveThumbSizeGroup({
                layout: 'grid',
                cssWidth: 600,
                devicePixelRatio: 2,
                forceTiny: false,
            }).key,
        ).toBe('huge')
    })

    it('升级档位不低于基础档', () => {
        for (const group of thumbSizeGroups) {
            expect(group.idle).toBeGreaterThanOrEqual(group.base)
        }
    })

    it('非法宽度回退到最小档', () => {
        const group = resolveThumbSizeGroup({
            layout: 'grid',
            cssWidth: Number.NaN,
            devicePixelRatio: 1,
            forceTiny: false,
        })
        expect(group.key).toBe('tiny')
    })

    it('严格清晰度按 DPR 选不小于显示像素的最小档', () => {
        expect(strictTierFor(80, 1)).toBe(256)
        expect(strictTierFor(200, 2)).toBe(1024)
        expect(strictTierFor(600, 2)).toBe(2048)
        expect(strictTierFor(3000, 2)).toBe(4096)
    })
})
