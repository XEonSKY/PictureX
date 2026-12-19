import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestEnvelope } from '../../../../src/renderer/contracts'
import { clearStorageCache } from '../../../../src/renderer/util/api/system.ts'

/** 捕获渲染层发给引擎的请求。 */
const invoke = vi.fn()

/**
 * 读取第 n 次引擎调用的请求信封。
 *
 * @param index 调用序号
 * @returns 请求信封
 */
function envelopeAt(index: number): RequestEnvelope {
    return invoke.mock.calls[index]?.[0] as RequestEnvelope
}

beforeEach(() => {
    invoke.mockReset()
    invoke.mockResolvedValue({ ok: true, data: { removedBytes: 0, removedEntries: 0 } })
    vi.stubGlobal('window', { picturex: { engine: { invoke } } })
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('清理缓存接口', () => {
    it('DELETE /system/cache 携带勾选范围', async () => {
        await clearStorageCache(['thumb', 'remote'])
        const envelope = envelopeAt(0)
        expect(envelope.method).toBe('DELETE')
        expect(envelope.path).toBe('/system/cache')
        expect(envelope.body).toEqual({ scopes: ['thumb', 'remote'] })
    })

    it('只勾选远程缓存时仅提交 remote', async () => {
        await clearStorageCache(['remote'])
        expect(envelopeAt(0).body).toEqual({ scopes: ['remote'] })
    })
})
