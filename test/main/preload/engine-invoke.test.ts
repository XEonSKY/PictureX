import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { enginePortChannels } from '../../../src/renderer/contracts/window-api.ts'

interface ExposedApi {
    engine: {
        invoke: (envelope: unknown, options?: unknown) => Promise<unknown>
        cancel: (id: string) => void
    }
}

const state = vi.hoisted(() => ({
    api: null as ExposedApi | null,
    listeners: new Map<string, (...args: unknown[]) => void>(),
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
        invoke: vi.fn(async () => undefined),
        send: vi.fn(),
        removeListener: vi.fn(),
    },
    webUtils: { getPathForFile: () => '' },
}))

/** 模拟的引擎 MessagePort。 */
interface FakePort {
    onmessage: ((event: { data: unknown }) => void) | null
    postMessage: ReturnType<typeof vi.fn>
    start: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
}

let port: FakePort

/** 请求信封。 */
const envelope = {
    id: 'req-1',
    method: 'GET',
    path: '/albums',
    params: {},
    query: {},
    body: undefined,
}

beforeAll(async () => {
    await import('../../../src/preload/index.ts')
    if (!state.api) throw new Error('preload did not expose picturex api')
    port = {
        onmessage: null,
        postMessage: vi.fn(),
        start: vi.fn(),
        close: vi.fn(),
    }
    state.listeners.get(enginePortChannels.deliver)?.({ ports: [port] })
})

beforeEach(() => {
    port.postMessage.mockClear()
})

describe('preload engine 请求桥接', () => {
    it('invoke 不依赖 AbortSignal，携带普通对象参数也能正常发出与接收响应', async () => {
        const pending = state.api!.engine.invoke(envelope, { signal: {} })
        expect(port.postMessage).toHaveBeenCalledWith({ kind: 'request', envelope })
        port.onmessage?.({
            data: { kind: 'response', id: 'req-1', response: { ok: true, data: 1 } },
        })
        await expect(pending).resolves.toEqual({ ok: true, data: 1 })
    })

    it('cancel(id) 立即以 UNAVAILABLE 结束挂起请求并通知引擎取消', async () => {
        const pending = state.api!.engine.invoke({ ...envelope, id: 'req-2' })
        state.api!.engine.cancel('req-2')
        await expect(pending).resolves.toEqual({
            ok: false,
            error: { code: 'UNAVAILABLE', message: '请求已取消' },
        })
        expect(port.postMessage).toHaveBeenCalledWith({ kind: 'cancel', id: 'req-2' })
    })
})
