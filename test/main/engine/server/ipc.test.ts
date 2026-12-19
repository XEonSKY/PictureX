import { describe, expect, it } from 'vitest'
import type { EnginePortMessage } from '../../../../src/renderer/contracts'
import { createIpcTransport, type IpcPortLike } from '../../../../src/main/engine/server/ipc.ts'
import { nextMacrotask, waitUntil } from '../../../helpers/async.ts'

/** 构造一个可注入消息的假端口。 */
function createPort(): {
    port: IpcPortLike
    sent: EnginePortMessage[]
    deliver: (data: unknown) => void
} {
    let listener: ((event: { data: unknown }) => void) | null = null
    const sent: EnginePortMessage[] = []
    const port: IpcPortLike = {
        on(_event, next) {
            listener = next
        },
        postMessage(message) {
            sent.push(message as EnginePortMessage)
        },
        start() {},
        close() {},
    }
    return {
        port,
        sent,
        deliver: (data) => {
            listener?.({ data })
        },
    }
}

describe('createIpcTransport 取消协议', () => {
    it('收到 cancel 时中止对应请求的信号', async () => {
        const { port, sent, deliver } = createPort()
        const transport = createIpcTransport(port)
        let aborted = false
        void transport.start(async (_envelope, options) => {
            await new Promise<void>((resolve) => {
                if (options?.signal?.aborted) {
                    aborted = true
                    resolve()
                    return
                }
                options?.signal?.addEventListener('abort', () => {
                    aborted = true
                    resolve()
                })
            })
            return { ok: true, data: 'done' }
        })

        deliver({
            kind: 'request',
            envelope: {
                id: 'req-1',
                method: 'GET',
                path: '/slow',
                params: {},
                query: {},
                body: null,
            },
        })
        await nextMacrotask()
        expect(aborted).toBe(false)

        deliver({ kind: 'cancel', id: 'req-1' })
        await nextMacrotask()

        expect(aborted).toBe(true)
        expect(sent.filter((message) => message.kind === 'response')).toEqual([
            { kind: 'response', id: 'req-1', response: { ok: true, data: 'done' } },
        ])
    })

    it('信封格式非法时直接返回 BAD_REQUEST', async () => {
        const { port, sent, deliver } = createPort()
        const transport = createIpcTransport(port)
        let handled = 0
        void transport.start(async () => {
            handled += 1
            return { ok: true, data: null }
        })

        deliver({ kind: 'request', envelope: { id: 'req-bad', method: 'TRACE', path: '/x' } })
        deliver({ kind: 'request', envelope: null })
        await nextMacrotask()

        expect(handled).toBe(0)
        const responses = sent.filter((message) => message.kind === 'response')
        expect(responses).toHaveLength(2)
        for (const response of responses) {
            expect(response.kind === 'response' && response.response.ok).toBe(false)
            expect(
                response.kind === 'response' && !response.response.ok
                    ? response.response.error.code
                    : null,
            ).toBe('BAD_REQUEST')
        }
    })

    it('在途请求达到上限时拒绝新请求', async () => {
        const { port, sent, deliver } = createPort()
        const transport = createIpcTransport(port)
        /** 挂起中的请求：全部等着同一个开关，构造满负载。 */
        const gates: (() => void)[] = []
        void transport.start(async () => {
            await new Promise<void>((resolve) => {
                gates.push(resolve)
            })
            return { ok: true, data: null }
        })

        for (let index = 0; index < 64; index += 1) {
            deliver({
                kind: 'request',
                envelope: {
                    id: `req-${String(index)}`,
                    method: 'GET',
                    path: '/slow',
                    params: {},
                    query: {},
                    body: null,
                },
            })
        }
        await nextMacrotask()
        deliver({
            kind: 'request',
            envelope: {
                id: 'req-over',
                method: 'GET',
                path: '/slow',
                params: {},
                query: {},
                body: null,
            },
        })
        await nextMacrotask()

        const rejected = sent.filter(
            (message) => message.kind === 'response' && message.id === 'req-over',
        )
        expect(rejected).toHaveLength(1)
        expect(
            rejected[0]?.kind === 'response' && !rejected[0].response.ok
                ? rejected[0].response.error.code
                : null,
        ).toBe('UNAVAILABLE')

        for (const release of gates) {
            release()
        }
        await nextMacrotask()
    })

    it('无关的 cancel 不影响在途请求', async () => {
        const { port, sent, deliver } = createPort()
        const transport = createIpcTransport(port)
        let aborted = false
        void transport.start(async (_envelope, options) => {
            await new Promise<void>((resolve) => {
                options?.signal?.addEventListener('abort', () => {
                    aborted = true
                    resolve()
                })
                setTimeout(resolve, 20)
            })
            return { ok: true, data: null }
        })

        deliver({
            kind: 'request',
            envelope: { id: 'req-2', method: 'GET', path: '/x', params: {}, query: {}, body: null },
        })
        deliver({ kind: 'cancel', id: 'other' })
        // 等在途请求真正结束（收到响应），确认无关的 cancel 没有中止它。
        await waitUntil(() => sent.some((message) => message.kind === 'response'))
        expect(aborted).toBe(false)
    })
})
