import { describe, expect, it } from 'vitest'
import {
    pickThumbnailSize,
    pickThumbUrl,
    type ThumbLodSize,
} from '../../../src/renderer/util/thumbnail-lod.ts'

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
