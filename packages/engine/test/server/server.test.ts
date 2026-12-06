import { describe, expect, it } from 'vitest'
import type { RequestEnvelope, ResponseEnvelope } from '@picturex/contracts'
import { createFetchHandler } from '../../src/server/fetch.ts'
import { createEngineServer } from '../../src/server/server.ts'
import type { EngineRequestHandler, EngineTransport } from '../../src/server/types.ts'

/**
 * 记录请求并返回固定响应。
 *
 * @param seen 收集请求信封
 * @returns 请求处理函数
 */
function recorder(seen: RequestEnvelope[]): EngineRequestHandler {
    return async (envelope) => {
        seen.push(envelope)
        return { ok: true, data: { echo: envelope.path } }
    }
}

describe('Fetch 适配器', () => {
    it('把 Request 映射为请求信封并返回 JSON 响应', async () => {
        const seen: RequestEnvelope[] = []
        const handle = createFetchHandler(recorder(seen), { requestId: () => 'req-1' })

        const response = await handle(
            new Request('http://localhost/albums/a1/assets?limit=20', { method: 'GET' }),
        )

        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
        expect(await response.json()).toEqual({ ok: true, data: { echo: '/albums/a1/assets' } })
        expect(seen[0]).toMatchObject({
            id: 'req-1',
            method: 'GET',
            path: '/albums/a1/assets',
            params: {},
            query: { limit: '20' },
        })
    })

    it('解析 JSON 请求体并剥离 basePath', async () => {
        const seen: RequestEnvelope[] = []
        const handle = createFetchHandler(recorder(seen), { basePath: '/api/v1' })

        await handle(
            new Request('http://localhost/api/v1/settings', {
                method: 'PATCH',
                body: JSON.stringify({ theme: 'dark' }),
            }),
        )

        expect(seen[0]).toMatchObject({
            method: 'PATCH',
            path: '/settings',
            body: { theme: 'dark' },
        })
    })

    it('非法 JSON 返回 400 且不进入处理器', async () => {
        const seen: RequestEnvelope[] = []
        const handle = createFetchHandler(recorder(seen))

        const response = await handle(
            new Request('http://localhost/settings', { method: 'PATCH', body: '{broken' }),
        )

        expect(response.status).toBe(400)
        expect(seen).toHaveLength(0)
    })

    it('按错误码映射 HTTP 状态', async () => {
        const handle = createFetchHandler(async () => ({
            ok: false,
            error: { code: 'NOT_FOUND', message: '缺少资源' },
        }))

        const response = await handle(new Request('http://localhost/missing'))

        expect(response.status).toBe(404)
        expect(await response.json()).toEqual({
            ok: false,
            error: { code: 'NOT_FOUND', message: '缺少资源' },
        })
    })

    it('处理器抛错时返回 500 信封', async () => {
        const handle = createFetchHandler(async () => {
            throw new Error('boom')
        })

        const response = await handle(new Request('http://localhost/boom'))

        expect(response.status).toBe(500)
        expect(await response.json()).toMatchObject({
            ok: false,
            error: { code: 'INTERNAL', message: 'boom' },
        })
    })
})

describe('引擎服务', () => {
    it('向已挂载的适配器广播事件', async () => {
        const events: string[] = []
        const transport: EngineTransport = {
            name: 'test',
            start() {
                return undefined
            },
            send(event) {
                events.push(event.type)
            },
        }
        const engine = {
            dataDir: '/tmp',
            dbPath: '/tmp/app.db',
            handle: async (envelope: RequestEnvelope): Promise<ResponseEnvelope<unknown>> => ({
                ok: true,
                data: envelope.path,
            }),
            close: () => undefined,
        }
        const server = createEngineServer(engine)
        await server.use(transport)

        server.emit({ type: 'engine.ready', seq: 1, pid: 1 })

        expect(events).toEqual(['engine.ready'])
        await expect(
            server.handler({
                id: 'a',
                method: 'GET',
                path: '/x',
                params: {},
                query: {},
                body: null,
            }),
        ).resolves.toEqual({ ok: true, data: '/x' })
    })

    it('单个适配器抛错时不影响其它适配器并自动摘除', async () => {
        const healthy: string[] = []
        const broken: EngineTransport = {
            name: 'broken',
            start() {
                return undefined
            },
            send() {
                throw new Error('窗口已关闭')
            },
        }
        const transport: EngineTransport = {
            name: 'healthy',
            start() {
                return undefined
            },
            send(event) {
                healthy.push(event.type)
            },
        }
        const engine = {
            dataDir: '/tmp',
            dbPath: '/tmp/app.db',
            handle: async (envelope: RequestEnvelope): Promise<ResponseEnvelope<unknown>> => ({
                ok: true,
                data: envelope.path,
            }),
            close: () => undefined,
        }
        const server = createEngineServer(engine)
        await server.use(broken)
        await server.use(transport)

        expect(() => server.emit({ type: 'engine.ready', seq: 1, pid: 1 })).not.toThrow()
        // 失效适配器被摘除后不再参与后续广播。
        expect(() => server.emit({ type: 'engine.ready', seq: 2, pid: 1 })).not.toThrow()
        expect(healthy).toEqual(['engine.ready', 'engine.ready'])
    })
})
