import { describe, expect, it } from 'vitest'
import {
    batchAssetsRoute,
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
    restoreMissingPixivRoute,
    warmThumbnailsRoute,
} from '../../../src/renderer/contracts/routes'

/** 已声明长超时语义的命令。 */
const longRoutes = [
    batchAssetsRoute,
    clearCacheRoute,
    clearPixivCacheRoute,
    convertUgoiraRoute,
    exportAssetsRoute,
    purgeThumbnailsRoute,
    purgeTrashRoute,
    warmThumbnailsRoute,
] as const

describe('命令契约', () => {
    it('长任务命令在契约中标注 long', () => {
        for (const route of longRoutes) {
            expect(route.timeout).toBe('long')
        }
    })

    it('长任务命令声明独立命令名而不是 HTTP 路径', () => {
        expect(clearCacheRoute.command).toBe('clearCache')
        expect(proxyPixivImageRoute.command).toBe('proxyPixivImage')
        expect(restoreMissingPixivRoute.command).toBe('restoreMissingPixiv')
        expect(readPixivCacheStatsRoute.command).toBe('readPixivCacheStats')
        expect(listPixivTagsRoute.command).toBe('listPixivTags')
        expect(fillPixivPagesRoute.timeout).toBe('long')
    })

    it('命令名唯一，不再携带 method/path 字段', () => {
        const routes = [
            ...longRoutes,
            fillPixivPagesRoute,
            listPixivTagsRoute,
            proxyPixivImageRoute,
            readPixivCacheStatsRoute,
            restoreMissingPixivRoute,
        ]
        const commands = routes.map((route) => route.command)
        expect(new Set(commands).size).toBe(commands.length)
        for (const route of routes) {
            expect('method' in route).toBe(false)
            expect('path' in route).toBe(false)
        }
    })

    it('补全与缓存清理的请求体默认值可被解析', () => {
        const restore = restoreMissingPixivRoute.body.parse({})
        expect(restore).toEqual({ target: 'thumb' })
        expect(() =>
            restoreMissingPixivRoute.body.parse({ target: 'original', minIntervalMs: 800 }),
        ).not.toThrow()
    })

    it('普通命令超时未声明即为默认短超时', () => {
        expect((readPixivCacheStatsRoute as { timeout?: string }).timeout).toBeUndefined()
        expect((listPixivTagsRoute as { timeout?: string }).timeout).toBeUndefined()
    })
})
