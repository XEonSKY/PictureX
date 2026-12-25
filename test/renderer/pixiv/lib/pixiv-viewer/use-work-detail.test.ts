import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import type { PixivIllustDetail, PixivWorkDetail } from '../../../../../src/renderer/contracts'
import { registerMessages } from '../../../../../src/renderer/util/i18n'
import { pixivMessages } from '../../../../../src/renderer/pixiv/lib/messages'
import {
    resolveAuthorKey,
    resolveDetailDescription,
    resolveDetailPublished,
    resolveDetailSize,
    resolveDetailStats,
    resolveIllustType,
    resolveIllustTypeLabel,
    resolvePageCount,
    resolveSeriesInfo,
    resolveSeriesText,
    resolveWorkTags,
    resolveWorkTitle,
    resolveWorkUserName,
    useWorkDetail,
} from '../../../../../src/renderer/pixiv/lib/pixiv-viewer/use-work-detail'

// 单元测试里没有模块装载流程，手动注册模块语言包，让派生标签与真实界面一致。
registerMessages('test-pixiv-viewer', pixivMessages)

/**
 * 造一份本地作品详情，只覆写用到的字段。
 *
 * @param overrides 需要覆盖的字段
 * @returns 作品详情
 */
function workDetail(overrides: Partial<PixivWorkDetail> = {}): PixivWorkDetail {
    return {
        illustId: '100',
        title: '本地标题',
        userName: '本地作者',
        userId: '10',
        pageCount: 2,
        tags: ['本地标签'],
        translatedTags: [],
        isUgoira: false,
        status: 'ok',
        fetchedAt: 0,
        localPages: 2,
        assetCount: 3,
        pages: [],
        ...overrides,
    } as PixivWorkDetail
}

/**
 * 造一份上游插画详情，只覆写用到的字段。
 *
 * @param overrides 需要覆盖的字段
 * @returns 上游详情
 */
function onlineDetail(overrides: Partial<PixivIllustDetail> = {}): PixivIllustDetail {
    return {
        id: '100',
        title: '上游标题',
        userName: '上游作者',
        userId: '10',
        pageCount: 2,
        urls: [],
        thumbUrl: null,
        tags: ['上游标签'],
        translatedTags: [],
        bookmarked: true,
        restrict: 'public',
        illustType: 'manga',
        createDate: '2025-01-02T03:04:05Z',
        width: 1200,
        height: 1600,
        xRestrict: 0,
        sanityLevel: 1,
        stats: { views: 10, bookmarks: 20, comments: 30 },
        description: '上游简介',
        series: { id: 's1', title: '系列名', order: 2 },
        ...overrides,
    } as PixivIllustDetail
}

/**
 * 造一份列表摘要。
 *
 * @returns 摘要对象
 */
function seed() {
    return {
        title: '摘要标题',
        userName: '摘要作者',
        tags: ['摘要标签'],
        userId: '99',
        pageCount: 5,
    }
}

describe('详情字段派生', () => {
    it('标题、作者与标签按本地 → 上游 → 摘要的优先级取值', () => {
        expect(
            resolveWorkTitle({ detail: workDetail(), online: onlineDetail(), seed: seed() }),
        ).toBe('本地标题')
        expect(resolveWorkTitle({ detail: null, online: onlineDetail(), seed: seed() })).toBe(
            '上游标题',
        )
        expect(resolveWorkTitle({ seed: seed() })).toBe('摘要标题')
        expect(resolveWorkTitle({})).toBe('')

        expect(
            resolveWorkUserName({ detail: workDetail(), online: onlineDetail(), seed: seed() }),
        ).toBe('本地作者')
        expect(
            resolveWorkTags({ detail: workDetail(), online: onlineDetail(), seed: seed() }),
        ).toEqual(['本地标签'])
        expect(resolveWorkTags({ online: onlineDetail() })).toEqual(['上游标签'])
    })

    it('作品类型本地优先，本地缺失时降级上游并翻译成界面标签', () => {
        const localSources = {
            detail: workDetail({ illustType: 'ugoira' }),
            online: onlineDetail(),
        }
        expect(resolveIllustType(localSources)).toBe('ugoira')
        const fallbackSources = { online: onlineDetail() }
        expect(resolveIllustType(fallbackSources)).toBe('manga')
        expect(resolveIllustTypeLabel('manga')).toBe('漫画')
        expect(resolveIllustTypeLabel('ugoira')).toBe('动图')
        expect(resolveIllustTypeLabel('illust')).toBe('插画')
        expect(resolveIllustTypeLabel(null)).toBeNull()
    })

    it('首图尺寸本地优先，缺失时降级上游；缺任一边时为 null', () => {
        expect(
            resolveDetailSize({
                detail: workDetail({ coverWidth: 800, coverHeight: 1000 }),
                online: onlineDetail(),
            }),
        ).toBe('800 × 1000')
        expect(resolveDetailSize({ online: onlineDetail() })).toBe('1200 × 1600')
        expect(resolveDetailSize({ online: onlineDetail({ width: null }) })).toBeNull()
        expect(resolveDetailSize({})).toBeNull()
    })

    it('发布时间本地优先，缺失时降级上游；非法时间返回 null', () => {
        const stamp = (timestamp: number): string => String(timestamp)
        expect(
            resolveDetailPublished(
                {
                    detail: workDetail({ createDate: '2025-03-04T00:00:00Z' }),
                    online: onlineDetail(),
                },
                stamp,
            ),
        ).toBe(String(Date.parse('2025-03-04T00:00:00Z')))
        expect(resolveDetailPublished({ online: onlineDetail() }, stamp)).toBe(
            String(Date.parse('2025-01-02T03:04:05Z')),
        )
        expect(
            resolveDetailPublished({ online: onlineDetail({ createDate: '不是时间' }) }, stamp),
        ).toBeNull()
        expect(resolveDetailPublished({}, stamp)).toBeNull()
    })

    it('系列信息本地优先，本地缺失时降级上游', () => {
        expect(
            resolveSeriesInfo({
                detail: workDetail({ series: { id: 's2', title: '本地系列', order: 1 } }),
                online: onlineDetail(),
            }),
        ).toEqual({ id: 's2', title: '本地系列', order: 1 })
        const sources = { online: onlineDetail() }
        expect(resolveSeriesInfo(sources)).toEqual({ id: 's1', title: '系列名', order: 2 })
        expect(resolveSeriesText(resolveSeriesInfo(sources))).toBe('系列名 · #2')
        expect(resolveSeriesText(null)).toBeNull()
        expect(resolveSeriesInfo({ detail: workDetail() })).toBeNull()
    })

    it('统计文案本地有效数据优先，缺失时降级上游；忽略全 0 缓存', () => {
        const translate = (key: string, params?: Record<string, string | number>): string =>
            key + JSON.stringify(params ?? {})
        expect(resolveDetailStats({ online: onlineDetail() }, translate)).toContain(
            'pixiv.detail.stats',
        )
        expect(
            resolveDetailStats(
                {
                    detail: workDetail({ stats: { views: 7, bookmarks: 8, comments: 9 } }),
                    online: onlineDetail(),
                },
                translate,
            ),
        ).toContain('"views":7')
        expect(
            resolveDetailStats(
                { detail: workDetail({ stats: { views: 0, bookmarks: 0, comments: 0 } }) },
                translate,
            ),
        ).toBeNull()
        expect(
            resolveDetailStats(
                { detail: workDetail({ stats: { views: 1, bookmarks: 0, comments: 0 } }) },
                translate,
            ),
        ).toContain('"views":1')
    })

    it('简介本地非空优先，空简介时降级上游', () => {
        expect(
            resolveDetailDescription({
                detail: workDetail({ description: '本地简介' }),
                online: onlineDetail(),
            }),
        ).toBe('本地简介')
        expect(resolveDetailDescription({ online: onlineDetail() })).toBe('上游简介')
        expect(
            resolveDetailDescription({
                detail: workDetail({ description: '' }),
                online: onlineDetail({ description: '上游简介' }),
            }),
        ).toBe('上游简介')
        expect(
            resolveDetailDescription({
                detail: workDetail({ description: '本地简介' }),
                online: onlineDetail({ description: '' }),
            }),
        ).toBe('本地简介')
        expect(resolveDetailDescription({})).toBe('')
    })

    it('作者键优先作者 ID，其次昵称兜底', () => {
        expect(resolveAuthorKey({ detail: workDetail() }, '本地作者')).toBe('10')
        expect(resolveAuthorKey({ detail: workDetail({ userId: null }) }, ' 本地作者 ')).toBe(
            'name:本地作者',
        )
        expect(resolveAuthorKey({ detail: workDetail({ userId: null }) }, '  ')).toBe('')
    })

    it('总页数取各来源最大值且至少为 1', () => {
        expect(
            resolvePageCount(
                {
                    detail: workDetail({ pageCount: 2, pages: [{}, {}] as never }),
                    online: onlineDetail({ pageCount: 4 }),
                    seed: seed(),
                },
                3,
            ),
        ).toBe(5)
        expect(resolvePageCount({}, 0)).toBe(1)
    })
})

describe('详情抽屉组合式函数', () => {
    it('返回派生字段、本地命中与收藏状态', () => {
        const detail = ref<PixivWorkDetail | null>(
            workDetail({
                localPages: 2,
                assetCount: 3,
                firstLocal: { albumId: 'a1', seq: 7 },
                pages: [
                    {
                        pageIndex: 1,
                        seq: 7,
                        albumId: 'a1',
                        assetId: null,
                        thumbUrl: null,
                        remoteThumbUrl: null,
                    },
                    {
                        pageIndex: 2,
                        seq: null,
                        albumId: null,
                        assetId: null,
                        thumbUrl: null,
                        remoteThumbUrl: null,
                    },
                ],
            }),
        )
        const online = ref<PixivIllustDetail | null>(onlineDetail())
        const seedRef = ref(seed())
        const pageIndex = ref(1)
        const state = useWorkDetail({
            detail,
            online,
            seed: seedRef,
            pageIndex,
            activePageCount: ref(2),
            illustId: ref('100'),
        })

        expect(state.title.value).toBe('本地标题')
        expect(state.detailSeries.value).toBe('系列名 · #2')
        expect(state.localSource.value).toEqual({ localPages: 2, assetCount: 3 })
        expect(state.localTarget.value).toEqual({ albumId: 'a1', seq: 7 })
        expect(state.bookmarked.value).toBe(true)
        expect(state.bookmarkReady.value).toBe(true)

        pageIndex.value = 2
        expect(state.localTarget.value).toEqual({ albumId: 'a1', seq: 7 })
    })
})
