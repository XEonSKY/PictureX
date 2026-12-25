import { describe, expect, it } from 'vitest'
import {
    AppError,
    createRouter,
    healthRoute,
    listAlbumsRoute,
    listAssetsRoute,
} from '../../../src/renderer/contracts'
import type { KernelRequest, RouteSchema } from '../../../src/renderer/contracts'

/**
 * 构造命令请求。
 *
 * @param route 命令定义
 * @param extra 附加字段
 * @returns 命令请求
 */
function requestFrom(
    route: RouteSchema,
    extra: {
        params?: Record<string, string>
        query?: Record<string, string>
        body?: unknown
    } = {},
): KernelRequest {
    return {
        id: 'req-1',
        command: route.command,
        params: extra.params ?? {},
        query: extra.query ?? {},
        body: extra.body,
    }
}

describe('命令路由器', () => {
    it('命令返回合规响应', async () => {
        const router = createRouter()
        router.on(healthRoute, () => ({ status: 'ok', uptimeMs: 12 }) as never)

        const response = await router.handle(requestFrom(healthRoute))

        expect(response).toEqual({ ok: true, data: { status: 'ok', uptimeMs: 12 } })
    })

    it('相册列表应用分页默认值', async () => {
        const router = createRouter()
        router.on(listAlbumsRoute, (ctx) => ({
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

        const response = await router.handle(
            requestFrom(listAlbumsRoute, { query: { limit: '30' } }),
        )

        expect(response.ok).toBe(true)
        if (response.ok) {
            expect(response.data).toMatchObject({ nextCursor: null })
        }
    })

    it('非法相册 ID 返回 BAD_REQUEST', async () => {
        const router = createRouter()
        router.on(listAssetsRoute, () => ({ items: [], nextCursor: null }))

        const response = await router.handle(
            requestFrom(listAssetsRoute, { params: { albumId: 'not-valid' } }),
        )

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('BAD_REQUEST')
        }
    })

    it('未知命令返回 NOT_FOUND', async () => {
        const router = createRouter()
        const response = await router.handle({
            id: 'req-1',
            command: 'missing',
            params: {},
            query: {},
            body: undefined,
        })
        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('NOT_FOUND')
        }
    })

    it('响应不符合契约时返回 INTERNAL', async () => {
        const router = createRouter()
        router.on(healthRoute, () => ({ status: 'degraded', uptimeMs: 1 }) as never)

        const response = await router.handle(requestFrom(healthRoute))

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('INTERNAL')
        }
    })

    it('AppError 保留错误码与诊断信息', async () => {
        const router = createRouter()
        router.on(healthRoute, () => {
            throw new AppError('UNAVAILABLE', '内核未就绪', { retry: true })
        })

        const response = await router.handle(requestFrom(healthRoute))

        expect(response).toEqual({
            ok: false,
            error: { code: 'UNAVAILABLE', message: '内核未就绪', details: { retry: true } },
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
        router.on(healthRoute, () => {
            order.push('handler')
            return { status: 'ok', uptimeMs: 1 } as never
        })

        await router.handle(requestFrom(healthRoute))

        expect(order).toEqual(['before', 'handler', 'after'])
    })

    it('移除命令后返回 NOT_FOUND，且可重新注册', async () => {
        const router = createRouter()
        router.on(healthRoute, () => ({ status: 'ok', uptimeMs: 1 }) as never)

        expect(router.remove({ command: healthRoute.command })).toBe(true)
        expect(router.routes).toHaveLength(0)
        const missing = await router.handle(requestFrom(healthRoute))
        expect(missing.ok).toBe(false)
        if (!missing.ok) {
            expect(missing.error.code).toBe('NOT_FOUND')
        }
        expect(router.remove({ command: healthRoute.command })).toBe(false)

        router.on(healthRoute, () => ({ status: 'ok', uptimeMs: 2 }) as never)
        const restored = await router.handle(requestFrom(healthRoute))
        expect(restored).toEqual({ ok: true, data: { status: 'ok', uptimeMs: 2 } })
    })

    it('查询参数类型可推导', async () => {
        const router = createRouter()
        router.on(listAssetsRoute, (ctx) => {
            const albumId: string = ctx.params.albumId
            const limit: number = ctx.query.limit
            const sort: 'takenAt' | 'addedAt' | 'seq' = ctx.query.sort
            return { items: [], nextCursor: `${albumId}-${String(limit)}-${sort}` }
        })

        const response = await router.handle(
            requestFrom(listAssetsRoute, {
                params: { albumId: '0a1b2c3d4e5f' },
                query: { limit: '10' },
            }),
        )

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
        router.on(healthRoute, () => {
            called = true
            return { status: 'ok', uptimeMs: 1 } as never
        })
        const controller = new AbortController()
        controller.abort()
        const response = await router.handle(requestFrom(healthRoute), {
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
        router.on(healthRoute, (ctx) => {
            seen = ctx.signal
            return { status: 'ok', uptimeMs: 1 } as never
        })
        await router.handle(requestFrom(healthRoute), { signal: controller.signal })
        expect(seen).toBe(controller.signal)
    })
})
