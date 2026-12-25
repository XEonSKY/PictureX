import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KernelRequest } from '../../../../src/renderer/contracts'
import { listAlbumsRoute, listAssetsRoute } from '../../../../src/renderer/contracts/routes'
import {
    EngineRequestError,
    createRequest,
    requestData,
} from '../../../../src/renderer/util/api/core'

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('requestData 取消语义', () => {
    it('只把请求信封传给桥接，不在 contextBridge 参数里携带 AbortSignal', async () => {
        const invoke = vi.fn(async () => ({ ok: true as const, data: { value: 42 } }))
        const cancel = vi.fn()
        vi.stubGlobal('window', { picturex: { engine: { invoke, cancel } } })
        const controller = new AbortController()

        const data = await requestData<{ value: number }>(
            createRequest(listAlbumsRoute, {}, { query: { limit: '60' } }),
            { signal: controller.signal },
        )

        expect(data).toEqual({ value: 42 })
        expect(invoke).toHaveBeenCalledTimes(1)
        // 第二个参数（含 signal）一旦进入 contextBridge 就会被剥离原型并触发 TypeError。
        expect(invoke.mock.calls[0]).toHaveLength(1)
        expect(cancel).not.toHaveBeenCalled()
    })

    it('中止信号触发时调用 cancel(id) 并以 UNAVAILABLE 结束本地请求', async () => {
        let resolveInvoke: (value: {
            ok: false
            error: { code: string; message: string }
        }) => void = () => {}
        const invoke = vi.fn((_envelope: KernelRequest) => {
            return new Promise<{ ok: false; error: { code: string; message: string } }>(
                (resolve) => {
                    resolveInvoke = resolve
                },
            )
        })
        const cancel = vi.fn((_id: string) => {
            resolveInvoke({ ok: false, error: { code: 'UNAVAILABLE', message: '请求已取消' } })
        })
        vi.stubGlobal('window', { picturex: { engine: { invoke, cancel } } })
        const controller = new AbortController()
        const envelope = createRequest(listAssetsRoute, { albumId: 'album-a' })

        const pending = requestData(envelope, { signal: controller.signal })
        controller.abort()

        await expect(pending).rejects.toMatchObject({
            name: 'EngineRequestError',
            code: 'UNAVAILABLE',
            message: '请求已取消',
        })
        expect(cancel).toHaveBeenCalledWith(envelope.id)
    })

    it('已经中止的信号不会向引擎发出请求', async () => {
        const invoke = vi.fn()
        const cancel = vi.fn()
        vi.stubGlobal('window', { picturex: { engine: { invoke, cancel } } })
        const controller = new AbortController()
        controller.abort()

        await expect(
            requestData(createRequest(listAlbumsRoute), { signal: controller.signal }),
        ).rejects.toBeInstanceOf(EngineRequestError)
        expect(invoke).not.toHaveBeenCalled()
        expect(cancel).not.toHaveBeenCalled()
    })
})
