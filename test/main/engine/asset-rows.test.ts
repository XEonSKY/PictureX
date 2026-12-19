import { describe, expect, it } from 'vitest'
import {
    buildMediaUrl,
    isHeicFilename,
    toAssetSummary,
    type AssetRow,
} from '../../../src/main/engine/asset-rows.ts'

/** 测试用媒体签名密钥。 */
const mediaSecret = 'test-media-secret'

/** 测试用相册 ID。 */
const albumId = 'abcdef123456'

/**
 * 构造测试资产行。
 *
 * @param filename 文件名
 * @param seq 资产序号
 * @returns 资产行
 */
function makeRow(filename: string, seq = 1): AssetRow {
    return {
        global_id: `ab12cd34-${albumId}-${String(seq)}`,
        album_id: albumId,
        seq,
        kind: 'image',
        width: 4000,
        height: 3000,
        taken_at: null,
        favorite: 0,
        filename,
    }
}

describe('isHeicFilename', () => {
    it('识别 HEIC/HEIF 且大小写不敏感', () => {
        expect(isHeicFilename('IMG_0001.heic')).toBe(true)
        expect(isHeicFilename('IMG_0001.HEIC')).toBe(true)
        expect(isHeicFilename('photo.HeIf')).toBe(true)
    })

    it('其它格式与无扩展名不算 HEIC', () => {
        expect(isHeicFilename('photo.jpg')).toBe(false)
        expect(isHeicFilename('heic')).toBe(false)
        expect(isHeicFilename('')).toBe(false)
    })
})

describe('buildMediaUrl', () => {
    it('缩略图、原图与预览生成不同地址', () => {
        const thumb = buildMediaUrl(mediaSecret, albumId, 3, 'thumb', 256)
        const original = buildMediaUrl(mediaSecret, albumId, 3, 'original')
        const preview = buildMediaUrl(mediaSecret, albumId, 3, 'preview')
        expect(thumb).toContain(`/media/thumb/${albumId}/3/256`)
        expect(original).toContain(`/media/original/${albumId}/3/full`)
        expect(preview).toContain(`/media/preview/${albumId}/3/full`)
        expect(new Set([thumb, original, preview]).size).toBe(3)
    })
})

describe('toAssetSummary', () => {
    it('HEIC 资产带预览地址，原图语义不变', () => {
        const summary = toAssetSummary(mediaSecret, makeRow('IMG_0001.HEIC', 5))
        expect(summary.originalUrl).toContain(`/media/original/${albumId}/5/full`)
        expect(summary.previewUrl).toContain(`/media/preview/${albumId}/5/full`)
    })

    it('其它格式不提供预览地址', () => {
        const summary = toAssetSummary(mediaSecret, makeRow('photo.jpg', 6))
        expect(summary.previewUrl).toBeNull()
        expect(summary.originalUrl).toContain(`/media/original/${albumId}/6/full`)
    })
})
