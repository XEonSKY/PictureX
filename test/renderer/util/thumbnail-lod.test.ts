import { describe, expect, it } from 'vitest'
import {
    classifyThumbPriority,
    pickThumbnailSize,
    pickThumbUrl,
    type ThumbLodSize,
} from '../../../src/renderer/util/thumbnail-lod'

describe('pickThumbnailSize', () => {
    it('按物理像素选择刚好够用的档位', () => {
        expect(pickThumbnailSize(1, 40)).toBe(64)
        expect(pickThumbnailSize(1, 200)).toBe(256)
        expect(pickThumbnailSize(1, 1000)).toBe(1024)
        expect(pickThumbnailSize(1, 2000)).toBe(2048)
    })

    it('高 DPI 屏幕提升档位', () => {
        expect(pickThumbnailSize(2, 40)).toBe(64)
        expect(pickThumbnailSize(2, 200)).toBe(1024)
        expect(pickThumbnailSize(2, 1200)).toBe(2048)
    })

    it('超出最大档位时封顶 4096', () => {
        expect(pickThumbnailSize(3, 4000)).toBe(4096)
    })
})

describe('pickThumbUrl', () => {
    const asset = (thumbUrls: Partial<Record<ThumbLodSize, string>>, thumbUrl = 'base') => ({
        thumbUrl,
        thumbUrls,
    })

    it('命中目标档位时直接返回', () => {
        expect(pickThumbUrl(asset({ 256: 'u256', 1024: 'u1024' }), 256)).toBe('u256')
    })

    it('缺失档位时向更大档回退，避免网格变模糊', () => {
        expect(pickThumbUrl(asset({ 1024: 'u1024' }), 256)).toBe('u1024')
        expect(pickThumbUrl(asset({ 2048: 'u2048' }), 1024)).toBe('u2048')
    })

    it('缺失档位时向更小档回退', () => {
        expect(pickThumbUrl(asset({ 64: 'u64' }), 1024)).toBe('u64')
    })

    it('多个可用档位时优先更大档，避免把图放大糊掉', () => {
        expect(pickThumbUrl(asset({ 64: 'u64', 1024: 'u1024' }), 256)).toBe('u1024')
        expect(pickThumbUrl(asset({ 64: 'u64', 1024: 'u1024' }), 2048)).toBe('u1024')
        expect(pickThumbUrl(asset({ 256: 'u256', 2048: 'u2048' }), 1024)).toBe('u2048')
    })

    it('没有更大档时才向更小档回退', () => {
        expect(pickThumbUrl(asset({ 64: 'u64', 256: 'u256' }), 1024)).toBe('u256')
    })

    it('没有可用档位时回退基础地址', () => {
        expect(pickThumbUrl({ thumbUrl: 'base', thumbUrls: {} }, 256)).toBe('base')
        expect(pickThumbUrl({ thumbUrl: 'base', thumbUrls: null }, 256)).toBe('base')
        expect(pickThumbUrl({ thumbUrl: null, thumbUrls: { 64: 'u64' } }, 1024)).toBe('u64')
    })
})

describe('classifyThumbPriority', () => {
    const tile = (index: number, y: number, height = 200) => ({ index, y, height })

    it('可见区优先 high、近屏 low、远屏 lazy', () => {
        // 视口 0..800，瓦片高 200；近屏 = 视口外半屏（400px）内。
        expect(classifyThumbPriority(tile(0, 0), 0, 800)).toBe('high')
        expect(classifyThumbPriority(tile(3, 600), 0, 800)).toBe('high')
        // 视口下方半屏内（800..1200）：近屏预热。
        expect(classifyThumbPriority(tile(5, 1000), 0, 800)).toBe('low')
        // 更远（虚拟窗口缓冲区深处）：交给浏览器延迟加载。
        expect(classifyThumbPriority(tile(8, 1401), 0, 800)).toBe('lazy')
        expect(classifyThumbPriority(tile(20, 2400), 0, 800)).toBe('lazy')
        // 视口上方半屏内也属于近屏。
        expect(classifyThumbPriority(tile(0, 1500), 2000, 800)).toBe('low')
        expect(classifyThumbPriority(tile(0, 1100), 2000, 800)).toBe('lazy')
        expect(classifyThumbPriority(tile(0, 0), 2400, 800)).toBe('lazy')
    })

    it('视口尚未测量时首屏 24 张为 high，其余 lazy', () => {
        expect(classifyThumbPriority(tile(0, 0), 0, 0)).toBe('high')
        expect(classifyThumbPriority(tile(23, 0), 0, 0)).toBe('high')
        expect(classifyThumbPriority(tile(24, 0), 0, 0)).toBe('lazy')
    })

    it('滚动到深处时只按当前视口判定，不依赖下标', () => {
        expect(classifyThumbPriority(tile(500, 40000), 39800, 800)).toBe('high')
        expect(classifyThumbPriority(tile(0, 0), 39800, 800)).toBe('lazy')
    })
})
