import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestEnvelope } from '../../../../src/renderer/contracts'
import { tagAlbumAssets } from '../../../../src/renderer/util/api/ai.ts'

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
    invoke.mockResolvedValue({ ok: true, data: { tagged: 0, skipped: 0, failed: 0 } })
    vi.stubGlobal('window', { picturex: { engine: { invoke } } })
})

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('AI 索引接口', () => {
    it('未指定方式时使用零样本', async () => {
        await tagAlbumAssets('album-1')
        expect(envelopeAt(0).body).toEqual({ limit: 200, mode: 'zero-shot' })
    })

    it('显式传入生成式方式', async () => {
        await tagAlbumAssets('album-1', undefined, 200, 'generative')
        expect(envelopeAt(0).body).toEqual({ limit: 200, mode: 'generative' })
    })

    it('指定资产序号时保留 seqs', async () => {
        await tagAlbumAssets('album-1', [3, 7], 50, 'generative')
        expect(envelopeAt(0).body).toEqual({ seqs: [3, 7], limit: 50, mode: 'generative' })
    })

    it('只补向量时透传 vectorOnly', async () => {
        await tagAlbumAssets('album-1', [5], 20, 'zero-shot', true)
        expect(envelopeAt(0).body).toEqual({
            seqs: [5],
            limit: 20,
            mode: 'zero-shot',
            vectorOnly: true,
        })
    })
})
