import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createRouter, defineRoute } from '../../../../src/renderer/contracts/router.ts'

describe('命令路由边界', () => {
    it('默认复用同一个只读取消信号，不逐请求创建 AbortController', async () => {
        const router = createRouter({ validateResponse: false })
        const seen: AbortSignal[] = []
        router.on(defineRoute({ command: 'test.signal' }), (ctx) => {
            seen.push(ctx.signal)
            return null
        })
        const request = {
            id: 'r1',
            command: 'test.signal',
            params: {},
            query: {},
            body: undefined,
        }
        await router.handle(request)
        await router.handle({ ...request, id: 'r2' })
        expect(seen).toHaveLength(2)
        expect(seen[0]).toBe(seen[1])
        expect(seen[0]?.aborted).toBe(false)
    })

    it('在边界一次性校验并把已解析类型交给处理器', async () => {
        const router = createRouter({ validateResponse: false })
        router.on(
            defineRoute({
                command: 'test.query',
                query: z.object({ limit: z.coerce.number().int().min(1).max(10) }),
            }),
            (ctx) => ({ limit: ctx.query.limit, doubled: ctx.query.limit * 2 }),
        )
        const success = await router.handle({
            id: 'r1',
            command: 'test.query',
            params: {},
            query: { limit: '4' },
            body: undefined,
        })
        expect(success).toEqual({ ok: true, data: { limit: 4, doubled: 8 } })
        const failure = await router.handle({
            id: 'r2',
            command: 'test.query',
            params: {},
            query: { limit: '99' },
            body: undefined,
        })
        expect(failure.ok).toBe(false)
        if (!failure.ok) {
            expect(failure.error.code).toBe('BAD_REQUEST')
        }
    })
})
