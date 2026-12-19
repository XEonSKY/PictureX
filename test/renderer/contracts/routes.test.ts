import { describe, expect, it } from 'vitest'
import {
    batchAssetsRoute,
    benchmarkInferenceRoute,
    clearCacheRoute,
    clearPixivCacheRoute,
    convertUgoiraRoute,
    exportAssetsRoute,
    fillPixivPagesRoute,
    listPixivTagsRoute,
    proxyPixivImageRoute,
    purgeThumbnailsRoute,
    purgeTrashRoute,
    readPixivCacheStatsRoute,
    resolveRouteTimeout,
    restoreMissingPixivRoute,
    tagAssetsRoute,
    warmThumbnailsRoute,
} from '../../../src/renderer/contracts/routes.ts'

/** 把路由模板中的路径参数替换为具体值。 */
function concretePath(template: string): string {
    return template.replace(/:[^/]+/g, 'sample1')
}

/** 已声明长超时语义的路由。 */
const longRoutes = [
    batchAssetsRoute,
    benchmarkInferenceRoute,
    clearCacheRoute,
    clearPixivCacheRoute,
    convertUgoiraRoute,
    exportAssetsRoute,
    purgeThumbnailsRoute,
    purgeTrashRoute,
    tagAssetsRoute,
    warmThumbnailsRoute,
] as const

describe('resolveRouteTimeout', () => {
    it('长任务路由在契约中标注 long 并解析为长超时', () => {
        for (const route of longRoutes) {
            expect(route.timeout).toBe('long')
            expect(resolveRouteTimeout(route.method, concretePath(route.path))).toBe('long')
        }
    })

    it('未知路由默认短超时，不按路径后缀猜测', () => {
        expect(resolveRouteTimeout('POST', '/unknown')).toBe('default')
        expect(resolveRouteTimeout('POST', '/unknown/exports')).toBe('default')
        expect(resolveRouteTimeout('POST', '/albums/sample1/unknown')).toBe('default')
        expect(resolveRouteTimeout('DELETE', '/unknown/thumbnails')).toBe('default')
    })

    it('普通路由与相似路径保持短超时', () => {
        expect(resolveRouteTimeout('GET', '/albums')).toBe('default')
        expect(resolveRouteTimeout('GET', '/albums/sample1/assets')).toBe('default')
        expect(resolveRouteTimeout('POST', '/tasks/sample1/start')).toBe('default')
        expect(resolveRouteTimeout('POST', '/albums/sample1/pixiv/sync')).toBe('default')
        // 方法不匹配时按未知路由处理。
        expect(resolveRouteTimeout('GET', '/system/cache')).toBe('default')
        // 首次抽帧要起 ffmpeg，按长耗时登记；其余资产子路由仍是短超时。
        expect(resolveRouteTimeout('GET', '/albums/sample1/assets/7/frame')).toBe('long')
        expect(resolveRouteTimeout('GET', '/albums/sample1/assets/7/info')).toBe('default')
    })

    it('路径参数可匹配任意段，查询串不影响解析', () => {
        expect(resolveRouteTimeout('DELETE', '/albums/abc123/assets/7/trash')).toBe('default')
        expect(resolveRouteTimeout('DELETE', '/system/cache?dry=1')).toBe('long')
        expect(resolveRouteTimeout('POST', '/pixiv/ugoira/123456/convert')).toBe('long')
    })

    it('Pixiv 0.3 新增路由按声明解析超时', () => {
        // 补全进任务中心，响应只有 taskId，因此仍是短超时。
        expect((restoreMissingPixivRoute as { timeout?: string }).timeout).toBeUndefined()
        expect(
            resolveRouteTimeout(
                restoreMissingPixivRoute.method,
                concretePath(restoreMissingPixivRoute.path),
            ),
        ).toBe('default')
        // 缓存统计是普通读操作。
        expect((readPixivCacheStatsRoute as { timeout?: string }).timeout).toBeUndefined()
        expect(resolveRouteTimeout('GET', '/pixiv/cache')).toBe('default')
        // 清理要删目录并清索引行，按长耗时登记。
        expect(clearPixivCacheRoute.timeout).toBe('long')
        expect(resolveRouteTimeout('DELETE', '/pixiv/cache')).toBe('long')
        // 图片代理要下载原图，按长耗时登记；标签列表仍是短超时。
        expect(proxyPixivImageRoute.timeout).toBe('long')
        expect(resolveRouteTimeout('POST', '/pixiv/image')).toBe('long')
        expect(resolveRouteTimeout('GET', '/pixiv/tags')).toBe('default')
        // 与既有缺页补全不互相干扰。
        expect(resolveRouteTimeout('POST', '/albums/abc123/pixiv/fill')).toBe('long')
        expect(fillPixivPagesRoute.timeout).toBe('long')
    })
})

describe('Pixiv 0.3 路由与方法', () => {
    it('新增与改造路由的方法与路径符合契约', () => {
        expect([proxyPixivImageRoute.method, proxyPixivImageRoute.path]).toEqual([
            'POST',
            '/pixiv/image',
        ])
        expect([restoreMissingPixivRoute.method, restoreMissingPixivRoute.path]).toEqual([
            'POST',
            '/albums/:albumId/pixiv/restore',
        ])
        expect([readPixivCacheStatsRoute.method, readPixivCacheStatsRoute.path]).toEqual([
            'GET',
            '/pixiv/cache',
        ])
        expect([clearPixivCacheRoute.method, clearPixivCacheRoute.path]).toEqual([
            'DELETE',
            '/pixiv/cache',
        ])
        expect([listPixivTagsRoute.method, listPixivTagsRoute.path]).toEqual(['GET', '/pixiv/tags'])
    })

    it('补全与缓存清理的请求体默认值可被解析', () => {
        const restore = restoreMissingPixivRoute.body.parse({})
        expect(restore).toEqual({ target: 'thumb' })
        expect(() =>
            restoreMissingPixivRoute.body.parse({ target: 'original', minIntervalMs: 800 }),
        ).not.toThrow()
        expect(() => restoreMissingPixivRoute.body.parse({ target: 'both' })).toThrow()

        const clear = clearPixivCacheRoute.body.parse({ partitions: ['thumb', 'original'] })
        expect(clear.partitions).toEqual(['thumb', 'original'])
        expect(() => clearPixivCacheRoute.body.parse({ partitions: [] })).toThrow()
        expect(() => clearPixivCacheRoute.body.parse({ partitions: ['remote'] })).toThrow()

        const stats = readPixivCacheStatsRoute.response.parse({
            bytes: { thumb: 1, large: 0, avatar: 0, cover: 0, original: 4 },
            files: { thumb: 1, large: 0, avatar: 0, cover: 0, original: 1 },
            totalBytes: 5,
            measuredAt: 1,
        })
        expect(stats.totalBytes).toBe(5)
    })

    it('图片代理请求带用途与刷新默认值，结果带缓存键', () => {
        const body = proxyPixivImageRoute.body.parse({ url: 'https://i.pximg.net/a.jpg' })
        expect(body).toEqual({ url: 'https://i.pximg.net/a.jpg', usage: 'thumb', refresh: false })
        expect(() =>
            proxyPixivImageRoute.body.parse({ url: 'https://i.pximg.net/a.jpg', usage: 'cover' }),
        ).not.toThrow()

        const result = proxyPixivImageRoute.response.parse({
            url: 'pxcache://abc',
            cacheKey: 'abc',
            cached: true,
            bytes: 1024,
        })
        expect(result.cached).toBe(true)
    })
})
