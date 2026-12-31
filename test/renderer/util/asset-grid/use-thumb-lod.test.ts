import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useThumbLod } from '../../../../src/renderer/util/asset-grid/use-thumb-lod'

const asset = {
    kind: 'image',
    thumbUrl: 'u540',
    thumbUrls: { 540: 'u540', 1200: 'u1200' },
    previewUrl: null,
    originalUrl: 'original-file',
} as unknown as AssetSummary

function lod(layout: 'grid' | 'list', strict: boolean, tileWidth = 40, devicePixelRatio = 1) {
    return useThumbLod({
        layout: () => layout,
        tileWidth: () => tileWidth,
        forceTiny: () => false,
        strict: () => strict,
        revision: () => 0,
        devicePixelRatio: { value: devicePixelRatio },
    })
}

describe('useThumbLod 两档缩略图', () => {
    it('详情列表与小尺寸网格使用 540 中图', () => {
        expect(lod('list', true).srcFor(asset)).toBe('u540')
        expect(lod('list', false).srcFor(asset)).toBe('u540')
        expect(lod('grid', true).srcFor(asset)).toBe('u540')
    })

    it('大尺寸显示按屏幕物理像素切换到 1200 大图', () => {
        expect(lod('grid', true, 700, 1).srcFor(asset)).toBe('u1200')
        expect(lod('grid', true, 400, 2).srcFor(asset)).toBe('u1200')
    })

    it('显示需求超过 1200 时切到原图', () => {
        expect(lod('grid', true, 1300, 1).srcFor(asset)).toBe('original-file')
        expect(lod('grid', true, 700, 2).srcFor(asset)).toBe('original-file')
    })
})
