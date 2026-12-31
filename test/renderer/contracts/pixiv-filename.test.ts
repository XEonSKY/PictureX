import { describe, expect, it } from 'vitest'
import {
    extractPixivIllustId,
    parsePixivFilename,
    pixivIllustPageUrl,
} from '../../../src/renderer/contracts/pixiv-filename'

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
        expect(parsePixivFilename('12345678_p0_master1200.jpg')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
        expect(parsePixivFilename('12345678_p0 (1).jpg')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
        expect(parsePixivFilename('pixiv_12345678_p1.png')).toEqual({
            illustId: '12345678',
            pageIndex: 1,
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
        expect(parsePixivFilename('12345678_master1200.jpg')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
        expect(parsePixivFilename('12345678 (1).jpg')).toEqual({
            illustId: '12345678',
            pageIndex: 0,
        })
    })

    it('拒绝非 Pixiv 命名', () => {
        expect(parsePixivFilename('IMG_20230101_123456.jpg')).toBeNull()
        expect(parsePixivFilename('1234.jpg')).toBeNull()
        expect(parsePixivFilename('1234567890123.jpg')).toBeNull()
        expect(parsePixivFilename('photo.png')).toBeNull()
        // 以数字开头的哈希文件名、日期前缀文件名、哈希中夹带 _pN 的数字串都不能当作作品编号。
        expect(parsePixivFilename('993721f9a2b28c1fe3d5b8c1d2e3f4a5.jpg')).toBeNull()
        expect(parsePixivFilename('993721f9a2b28c1fe3d5b8c1d2e3f4a5.png')).toBeNull()
        expect(parsePixivFilename('20231230_photo.jpg')).toBeNull()
        expect(parsePixivFilename('12345678abc.jpg')).toBeNull()
        expect(parsePixivFilename('12345678_p0x.jpg')).toBeNull()
        expect(parsePixivFilename('')).toBeNull()
    })

    it('提取编号与作品页地址', () => {
        expect(extractPixivIllustId('12345678_p1.jpg')).toBe('12345678')
        expect(extractPixivIllustId('abc.png')).toBeNull()
        expect(pixivIllustPageUrl('12345678')).toBe('https://www.pixiv.net/artworks/12345678')
    })
})
