import { describe, expect, it } from 'vitest'
import {
    resizePixivThumbUrl,
    upgradePixivThumbUrl,
} from '../../../../src/renderer/pixiv/components/pixiv-card'

describe('upgradePixivThumbUrl', () => {
    it('540 缩略图升级到 1200 档，方形缩略图同时恢复原始比例文件名', () => {
        expect(
            upgradePixivThumbUrl(
                'https://i.pximg.net/c/540x540_70/img-master/img/2022/07/25/19/56/13/99990042_p0_master1200.jpg',
            ),
        ).toBe(
            'https://i.pximg.net/c/1200x1200/img-master/img/2022/07/25/19/56/13/99990042_p0_master1200.jpg',
        )
        expect(
            upgradePixivThumbUrl(
                'https://i.pximg.net/c/360x360_10/img-master/img/2022/07/25/19/56/13/99990042_p0_square1200.jpg',
            ),
        ).toBe(
            'https://i.pximg.net/c/1200x1200/img-master/img/2022/07/25/19/56/13/99990042_p0_master1200.jpg',
        )
        expect(upgradePixivThumbUrl(null)).toBeNull()
        const original = 'https://i.pximg.net/img-original/img/2022/99990042_p0.jpg'
        expect(upgradePixivThumbUrl(original)).toBe(original)
    })

    it('小尺寸相关作品可显式降到 540 档，避免 1200 档代理超时', () => {
        const large =
            'https://i.pximg.net/c/1200x1200/img-master/img/2022/07/25/19/56/13/99990042_p0_master1200.jpg'
        expect(resizePixivThumbUrl(large, 'medium')).toBe(
            'https://i.pximg.net/c/540x540_70/img-master/img/2022/07/25/19/56/13/99990042_p0_master1200.jpg',
        )
        expect(resizePixivThumbUrl(null, 'medium')).toBeNull()
    })
})
