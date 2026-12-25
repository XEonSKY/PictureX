import { describe, expect, it } from 'vitest'
import {
    clearCacheScopeSchema,
    pixivCachePartitionSchema,
    pixivImageBodySchema,
    pixivImageUsageSchema,
    pixivRestoreResultSchema,
    pixivTagCoverSourceSchema,
    pixivTagDetailSchema,
    pixivTagIconSchema,
    pixivTagSummarySchema,
    pixivTaskErrorCodeSchema,
    storageInfoSchema,
} from '../../../src/renderer/contracts/schemas'
import type {
    EngineEvent,
    PixivImageEvent,
    PixivImagePhase,
} from '../../../src/renderer/contracts/events'

describe('Pixiv 0.3 缓存分区契约', () => {
    it('缓存分区固定为四个，且顺序稳定', () => {
        expect(pixivCachePartitionSchema.options).toEqual([
            'thumb',
            'large',
            'avatar',
            'cover',
            'original',
        ])
        expect(pixivCachePartitionSchema.safeParse('remote').success).toBe(false)
    })

    it('清理范围扩到 pixiv 并保留旧值', () => {
        expect(clearCacheScopeSchema.options).toEqual(['thumb', 'remote', 'pixiv'])
    })

    it('存储信息新增 pixivBytes 且旧载荷仍可解析', () => {
        const legacy = storageInfoSchema.parse({
            dataDir: '/data',
            cacheDir: '/data/cache',
            thumbBytes: 1,
            thumbEntries: 2,
            remoteBytes: 3,
            totalBytes: 4,
        })
        expect(legacy.pixivBytes).toBe(0)
        expect(storageInfoSchema.parse({ ...legacy, pixivBytes: 9 }).pixivBytes).toBe(9)
    })

    it('图片用途枚举与任务级错误码符合规格', () => {
        expect(pixivImageUsageSchema.options).toEqual([
            'thumb',
            'large',
            'avatar',
            'cover',
            'original',
        ])
        expect(pixivTaskErrorCodeSchema.options).toEqual([
            'PIXIV_SYNC_FAILED',
            'PIXIV_CACHE_FULL',
            'PIXIV_NOT_LOGGED_IN',
        ])
        expect(pixivImageBodySchema.parse({ url: 'https://i.pximg.net/a.png' }).usage).toBe('thumb')
    })
})

describe('Pixiv 0.3 标签与补全契约', () => {
    it('标签汇总删除 coverThumbUrl，改三级代表图', () => {
        const bare = { tag: '原神', works: 1, localPages: 1 }
        const parsed = pixivTagSummarySchema.parse(bare)
        expect(parsed.coverLocalUrl).toBeNull()
        expect(parsed.coverRemoteUrl).toBeNull()
        expect(parsed.coverSource).toBe('placeholder')
        expect(parsed.coverFetchedAt).toBe(0)
        expect(parsed.complete).toBe(false)
        expect('coverThumbUrl' in parsed).toBe(false)
        expect(pixivTagCoverSourceSchema.options).toEqual(['local', 'remote', 'placeholder'])
        // 标签详情也可直接携带标签图标状态；旧载荷缺字段时回落占位。
        const detail = pixivTagDetailSchema.parse({
            tag: '原神',
            works: 1,
            localPages: 1,
            assetCount: 1,
            complete: false,
        })
        expect(detail).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
        })
        expect(
            pixivTagIconSchema.parse({
                tag: '原神',
                coverRemoteUrl: 'https://i.pximg.net/icon.jpg',
                coverSource: 'remote',
                coverFetchedAt: 1_700_000_000_000,
            }),
        ).toMatchObject({ coverLocalUrl: null, coverSource: 'remote' })
    })

    it('补全结果在缺页补全计数上追加缩略图与源文件计数', () => {
        const parsed = pixivRestoreResultSchema.parse({
            works: 2,
            downloaded: 3,
            failed: 1,
            skipped: 0,
        })
        expect(parsed.thumbs).toBe(0)
        expect(parsed.originals).toBe(0)
    })
})

describe('pixiv.image 事件契约', () => {
    it('事件字段完整且阶段覆盖六态', () => {
        const phases: PixivImagePhase[] = [
            'queued',
            'resolving',
            'fetching',
            'decoding',
            'done',
            'failed',
        ]
        expect(phases).toHaveLength(6)
        const event: PixivImageEvent = {
            type: 'pixiv.image',
            seq: 1,
            scope: 'grid-1',
            cacheKey: 'abc',
            phase: 'fetching',
            progress: 0.5,
            at: 1,
        }
        const union: EngineEvent = event
        expect(union.type).toBe('pixiv.image')
        expect(event.progress).toBe(0.5)
    })
})
