import { describe, expect, it } from 'vitest'
import {
    originalFromPixivThumbUrl,
    upgradePixivThumbUrl,
} from '../../../../src/renderer/components/pixiv/pixiv-card'

describe('Pixiv 图片地址推导', () => {
    it('把 master1200 缩略图转换为同页原图', () => {
        expect(
            originalFromPixivThumbUrl(
                'https://i.pximg.net/c/540x540_70/img-master/img/2024/01/02/03/04/05/12345678_p0_master1200.jpg',
            ),
        ).toBe('https://i.pximg.net/img-original/img/2024/01/02/03/04/05/12345678_p0.jpg')
    })

    it('保留分页序号并支持方形缩略图', () => {
        expect(
            originalFromPixivThumbUrl(
                'https://i.pximg.net/c/360x360_70/img-master/img/2024/01/02/03/04/05/12345678_p3_square1200.png',
            ),
        ).toBe('https://i.pximg.net/img-original/img/2024/01/02/03/04/05/12345678_p3.png')
    })

    it('非 Pixiv 图床或非标准路径不推导', () => {
        expect(
            originalFromPixivThumbUrl(
                'https://example.com/c/540x540_70/img-master/a_p0_master1200.jpg',
            ),
        ).toBeNull()
        expect(
            originalFromPixivThumbUrl('https://i.pximg.net/c/540x540_70/other/a_p0_master1200.jpg'),
        ).toBeNull()
        expect(originalFromPixivThumbUrl(null)).toBeNull()
    })

    it('旧的方形缩略图升级仍保持 540 档', () => {
        expect(
            upgradePixivThumbUrl(
                'https://i.pximg.net/c/360x360_70/img-master/img/2024/01/01/00/00/00/1_p0_square1200.jpg',
            ),
        ).toContain('/c/540x540_70/')
    })
})
