import { describe, expect, it } from 'vitest'
import {
    extractPixivIllustId,
    parsePixivFilename,
    pixivIllustPageUrl,
} from '../../../src/renderer/contracts/pixiv-filename.ts'

describe('Pixiv 文件名识别', () => {
    it('解析分页命名与页序号', () => {
        expect(parsePixivFilename('12345678_p0.jpg')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
        expect(parsePixivFilename('12345678_p3.png')).toEqual({
            illustId: '12345678',
            pageIndex: 3,
        })
        expect(parsePixivFilename('sub/12345678_p12.webp')).toEqual({
            illustId: '12345678',
            pageIndex: 12,
        })
    })

    it('解析纯编号命名', () => {
        expect(parsePixivFilename('12345678.jpg')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
        expect(parsePixivFilename('12345678_ugoira.gif')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
    })

    it('拒绝非 Pixiv 命名', () => {
        expect(parsePixivFilename('IMG_20230101_123456.jpg')).toBeNull()
        expect(parsePixivFilename('1234.jpg')).toBeNull()
        expect(parsePixivFilename('1234567890123.jpg')).toBeNull()
        expect(parsePixivFilename('photo.png')).toBeNull()
        expect(parsePixivFilename('')).toBeNull()
    })

    it('提取编号与作品页地址', () => {
        expect(extractPixivIllustId('12345678_p1.jpg')).toBe('12345678')
        expect(extractPixivIllustId('abc.png')).toBeNull()
        expect(pixivIllustPageUrl('12345678')).toBe('https://www.pixiv.net/artworks/12345678')
    })
})
