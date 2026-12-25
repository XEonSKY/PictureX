import { describe, expect, it } from 'vitest'
import type { PixivWorkSummary } from '../../../../src/renderer/contracts'
import {
    cardFromWork,
    originalFromPixivThumbUrl,
    upgradePixivThumbUrl,
} from '../../../../src/renderer/pixiv/components/pixiv-card'

/**
 * 构造本地作品摘要。
 *
 * @param overrides 覆盖字段
 * @returns 作品摘要
 */
function workSummary(overrides: Partial<PixivWorkSummary> = {}): PixivWorkSummary {
    return {
        illustId: '12345678',
        title: '作品',
        userName: '作者',
        userId: '77',
        pageCount: 1,
        tags: [],
        translatedTags: [],
        isUgoira: false,
        status: 'ok',
        fetchedAt: 1000,
        localPages: 0,
        assetCount: 0,
        coverThumbUrl: null,
        coverWidth: null,
        coverHeight: null,
        remoteThumbUrl: 'https://i.pximg.net/c/360x360_70/img-master/a_p0_square1200.jpg',
        illustType: 'illust',
        createDate: null,
        xRestrict: 0,
        sanityLevel: 1,
        stats: { views: 0, bookmarks: 0, comments: 0 },
        series: null,
        description: '',
        origin: 'local',
        hasLocalEver: false,
        ...overrides,
    }
}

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

describe('Pixiv 本地作品卡片', () => {
    it('远程已删除作品仍本地封面优先，本地缺失时保留远程降级地址', () => {
        const card = cardFromWork(
            workSummary({
                status: 'missing',
                coverThumbUrl: 'pxasset://cover',
                localPages: 1,
                assetCount: 1,
                firstLocal: { albumId: 'a1b2c3d4e5f6', seq: 1 },
            }),
        )

        expect(card.missing).toBe(true)
        expect(card.coverUrl).toBe('pxasset://cover')
        expect(card.remoteUrl).toContain('/c/540x540_70/')
    })

    it('正常作品保留升级后的远程缩略图地址', () => {
        const card = cardFromWork(workSummary({ status: 'ok' }))

        expect(card.missing).toBe(false)
        expect(card.remoteUrl).toContain('/c/540x540_70/')
    })
})
