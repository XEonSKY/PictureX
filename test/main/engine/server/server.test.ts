import { describe, expect, it } from 'vitest'
import type { RequestEnvelope, ResponseEnvelope } from '../../../../src/renderer/contracts'
import { createEngineServer } from '../../../../src/main/engine/server/server.ts'
import type { EngineTransport } from '../../../../src/main/engine/server/types.ts'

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
        const server = createEngineServer(engine as never)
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
        const server = createEngineServer(engine as never)
        await server.use(broken)
        await server.use(transport)

        expect(() => server.emit({ type: 'engine.ready', seq: 1, pid: 1 })).not.toThrow()
        // 失效适配器被摘除后不再参与后续广播。
        expect(() => server.emit({ type: 'engine.ready', seq: 2, pid: 1 })).not.toThrow()
        expect(healthy).toEqual(['engine.ready', 'engine.ready'])
    })
})
