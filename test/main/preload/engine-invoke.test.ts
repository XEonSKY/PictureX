import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

interface ExposedApi {
    engine: {
        invoke: (envelope: unknown, options?: unknown) => Promise<unknown>
        cancel: (id: string) => void
        onEvent: (listener: (event: unknown) => void) => () => void
    }
}

const state = vi.hoisted(() => ({
    api: null as ExposedApi | null,
    listeners: new Map<string, (...args: unknown[]) => void>(),
    invoke: vi.fn(async () => ({ ok: true as const, data: 1 })),
    send: vi.fn(),
}))

vi.mock('electron', () => ({
    contextBridge: {
        exposeInMainWorld: (_name: string, api: ExposedApi) => {
            state.api = api
        },
    },
    ipcRenderer: {
        on: (channel: string, listener: (...args: unknown[]) => void) => {
            state.listeners.set(channel, listener)
        },
        invoke: state.invoke,
        send: state.send,
        removeListener: vi.fn(),
    },
    webUtils: { getPathForFile: () => '' },
}))

/** 命令请求信封。 */
const envelope = {
    id: 'req-1',
    command: 'health',
    params: {},
    query: {},
    body: undefined,
}

beforeAll(async () => {
    await import('../../../src/preload')
    if (!state.api) throw new Error('preload did not expose picturex api')
})

beforeEach(() => {
    state.invoke.mockClear()
    state.send.mockClear()
})

describe('preload 内核直连桥接', () => {
    it('invoke 直接通过 ipcRenderer.invoke 转发命令并返回响应', async () => {
        const pending = state.api!.engine.invoke(envelope, { signal: {} })
        await expect(pending).resolves.toEqual({ ok: true, data: 1 })
        expect(state.invoke).toHaveBeenCalledWith('kernel:invoke', envelope)
    })

    it('cancel(id) 立即以 UNAVAILABLE 结束挂起请求并通知主进程取消', async () => {
        state.invoke.mockImplementationOnce(() => new Promise(() => undefined))
        const pending = state.api!.engine.invoke({ ...envelope, id: 'req-2' })
        state.api!.engine.cancel('req-2')
        await expect(pending).resolves.toEqual({
            ok: false,
            error: { code: 'UNAVAILABLE', message: '请求已取消' },
        })
        expect(state.send).toHaveBeenCalledWith('kernel:cancel', 'req-2')
    })

    it('主进程事件通道转发给订阅者', () => {
        const seen: unknown[] = []
        const unsubscribe = state.api!.engine.onEvent((event) => seen.push(event))
        state.listeners.get('kernel:event')?.({}, { type: 'library.changed' })
        unsubscribe()
        state.listeners.get('kernel:event')?.({}, { type: 'library.changed' })
        expect(seen).toEqual([{ type: 'library.changed' }])
    })
})
