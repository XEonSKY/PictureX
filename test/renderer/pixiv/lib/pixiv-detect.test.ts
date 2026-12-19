import { describe, expect, it } from 'vitest'
import {
    extractIllustId,
    illustPageUrl,
    isPixivFilename,
} from '../../../../src/renderer/pixiv/lib/pixiv-detect'

describe('Pixiv 文件名识别', () => {
    it('识别分页命名与纯编号命名', () => {
        expect(extractIllustId('12345678_p0.jpg')).toBe('12345678')
        expect(extractIllustId('12345678_p3.png')).toBe('12345678')
        expect(extractIllustId('12345678.jpg')).toBe('12345678')
    })

    it('拒绝非 Pixiv 命名', () => {
        expect(extractIllustId('IMG_20230101.jpg')).toBeNull()
        expect(isPixivFilename('cover.png')).toBe(false)
    })

    it('生成作品页地址', () => {
        expect(illustPageUrl('12345678')).toBe('https://www.pixiv.net/artworks/12345678')
    })
})
