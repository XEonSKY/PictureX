import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { resolveLocalImageStages } from '../../../../src/renderer/util/viewer/local-image-stages'

function asset(extra: Partial<AssetSummary> = {}): AssetSummary {
    return {
        id: '1:1',
        albumId: 1,
        seq: 1,
        filename: 'photo.jpg',
        kind: 'image',
        width: 4000,
        height: 3000,
        size: 1000,
        takenAt: null,
        addedAt: null,
        favorite: false,
        thumbUrl: 'medium-540',
        thumbUrls: { 540: 'medium-540', 1200: 'large-1200' },
        originalUrl: 'original-file',
        previewUrl: null,
        ...extra,
    }
}

describe('本地查看器中图大图原图', () => {
    it('解析中图、大图与原图三级地址', () => {
        expect(resolveLocalImageStages(asset())).toEqual({
            medium: 'medium-540',
            large: 'large-1200',
            original: 'original-file',
        })
    })

    it('HEIC 转码预览作为最终原图来源', () => {
        expect(resolveLocalImageStages(asset({ previewUrl: 'heic-preview' })).original).toBe(
            'heic-preview',
        )
    })

    it('没有更大档位时不重复使用中图作为大图', () => {
        const stages = resolveLocalImageStages(asset({ thumbUrls: { 540: 'medium-540' } }))
        expect(stages.medium).toBe('medium-540')
        expect(stages.large).toBeNull()
        expect(stages.original).toBe('original-file')
    })
})
