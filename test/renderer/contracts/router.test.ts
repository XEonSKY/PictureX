import { describe, expect, it } from 'vitest'
import {
    AppError,
    createRouter,
    getSettingsRoute,
    healthRoute,
    listAlbumsRoute,
    listAssetsRoute,
} from '../../../src/renderer/contracts/index.ts'
import type { RequestEnvelope } from '../../../src/renderer/contracts/index.ts'

/**
 * 构造请求信封。
 * @param method 方法
 * @param path 路径
 * @param extra 附加字段
 * @returns 请求信封
 */
function request(
    method: RequestEnvelope['method'],
    path: string,
    extra: { body?: unknown; query?: Record<string, string> } = {},
): RequestEnvelope {
    return {
        id: 'req-1',
        method,
        path,
        params: {},
        query: {},
        body: undefined,
        ...extra,
    }
}

describe('契约路由', () => {
    it('GET /health 返回合规响应', async () => {
        const router = createRouter()
        router.get(healthRoute, () => ({ status: 'ok', uptimeMs: 12 }) as never)

        const response = await router.handle(request('GET', '/health'))

        expect(response).toEqual({ ok: true, data: { status: 'ok', uptimeMs: 12 } })
    })

    it('相册列表应用分页默认值', async () => {
        const router = createRouter()
        router.get(listAlbumsRoute, (ctx) => ({
            items: [
                {
                    id: '0a1b2c3d4e5f',
                    name: '示例',
                    assetCount: 0,
                    coverAssetId: null,
                    coverUrl: null,
                    updatedAt: 1,
                } as never,
            ],
            nextCursor: ctx.query.cursor ?? null,
        }))

        const response = await router.handle(request('GET', '/albums?limit=30'))

        expect(response.ok).toBe(true)
        if (response.ok) {
            expect(response.data).toMatchObject({ nextCursor: null })
        }
    })

    it('非法相册 ID 返回 BAD_REQUEST', async () => {
        const router = createRouter()
        router.get(listAssetsRoute, () => ({ items: [], nextCursor: null }))

        const response = await router.handle(request('GET', '/albums/not-valid/assets'))

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('BAD_REQUEST')
        }
    })

    it('路径存在但方法不支持返回 405', async () => {
        const router = createRouter()
        router.get(
            getSettingsRoute,
            () =>
                ({
                    theme: 'light' as const,
                    language: 'zh-CN' as const,
                    thumbnailQuality: 80,
                }) as never,
        )

        const response = await router.handle(request('POST', '/settings'))

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('METHOD_NOT_ALLOWED')
            expect(response.error.details).toEqual({ allowedMethods: ['GET'] })
        }
    })

    it('未知路径返回 404', async () => {
        const router = createRouter()
        const response = await router.handle(request('GET', '/missing'))
        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('NOT_FOUND')
        }
    })

    it('响应不符合契约时返回 INTERNAL', async () => {
        const router = createRouter()
        router.get(healthRoute, () => ({ status: 'degraded', uptimeMs: 1 }) as never)

        const response = await router.handle(request('GET', '/health'))

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('INTERNAL')
        }
    })

    it('AppError 保留错误码与诊断信息', async () => {
        const router = createRouter()
        router.get(healthRoute, () => {
            throw new AppError('UNAVAILABLE', '引擎未就绪', { retry: true })
        })

        const response = await router.handle(request('GET', '/health'))

        expect(response).toEqual({
            ok: false,
            error: { code: 'UNAVAILABLE', message: '引擎未就绪', details: { retry: true } },
        })
    })

    it('中间件按洋葱顺序执行', async () => {
        const order: string[] = []
        const router = createRouter()
        router.use(async (_ctx, next) => {
            order.push('before')
            await next()
            order.push('after')
        })
        router.get(healthRoute, () => {
            order.push('handler')
            return { status: 'ok', uptimeMs: 1 } as never
        })

        await router.handle(request('GET', '/health'))

        expect(order).toEqual(['before', 'handler', 'after'])
    })

    it('移除路由后返回 404，且可重新注册', async () => {
        const router = createRouter()
        router.get(healthRoute, () => ({ status: 'ok', uptimeMs: 1 }) as never)

        expect(router.remove({ method: 'GET', path: '/health' })).toBe(true)
        expect(router.routes).toHaveLength(0)
        const missing = await router.handle(request('GET', '/health'))
        expect(missing.ok).toBe(false)
        if (!missing.ok) {
            expect(missing.error.code).toBe('NOT_FOUND')
        }
        expect(router.remove({ method: 'GET', path: '/health' })).toBe(false)

        router.get(healthRoute, () => ({ status: 'ok', uptimeMs: 2 }) as never)
        const restored = await router.handle(request('GET', '/health'))
        expect(restored).toEqual({ ok: true, data: { status: 'ok', uptimeMs: 2 } })
    })

    it('查询参数类型可推导', async () => {
        const router = createRouter()
        router.get(listAssetsRoute, (ctx) => {
            const albumId: string = ctx.params.albumId
            const limit: number = ctx.query.limit
            const sort: 'takenAt' | 'addedAt' | 'seq' = ctx.query.sort
            return { items: [], nextCursor: `${albumId}-${String(limit)}-${sort}` }
        })

        const response = await router.handle(request('GET', '/albums/0a1b2c3d4e5f/assets?limit=10'))

        expect(response.ok).toBe(true)
        if (response.ok) {
            expect(response.data).toEqual({ items: [], nextCursor: '0a1b2c3d4e5f-10-takenAt' })
        }
    })
})

describe('请求取消', () => {
    it('信号已中止时直接返回 UNAVAILABLE，不进入处理器', async () => {
        const router = createRouter()
        let called = false
        router.get(healthRoute, () => {
            called = true
            return { status: 'ok', uptimeMs: 1 } as never
        })
        const controller = new AbortController()
        controller.abort()
        const response = await router.handle(request('GET', '/health'), {
            signal: controller.signal,
        })
        expect(called).toBe(false)
        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('UNAVAILABLE')
        }
    })

    it('处理器能读到 ctx.signal', async () => {
        const router = createRouter()
        const controller = new AbortController()
        let seen: AbortSignal | null = null
        router.get(healthRoute, (ctx) => {
            seen = ctx.signal
            return { status: 'ok', uptimeMs: 1 } as never
        })
        await router.handle(request('GET', '/health'), { signal: controller.signal })
        expect(seen).toBe(controller.signal)
    })
})
