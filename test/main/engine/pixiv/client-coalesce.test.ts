import { describe, expect, it, vi } from 'vitest'
import { PixivClient } from '../../../../src/main/domain/pixiv/client.ts'

/**
 * 构造一份插画详情响应。
 *
 * @param illustId 作品 ID
 * @returns fetch 响应
 */
function detailResponse(illustId: string): Response {
    return new Response(
        JSON.stringify({
            illust: {
                id: illustId,
                title: `作品-${illustId}`,
                user: { id: '7', name: '画师' },
                page_count: 1,
                image_urls: { square_medium: 'https://i.pximg.net/sq.jpg' },
                tags: [],
            },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
    )
}

/**
 * 从请求地址里取 illust_id。
 *
 * @param input fetch 入参
 * @returns 作品 ID
 */
function illustIdOf(input: string | URL | Request): string {
    return (
        new URL(
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        ).searchParams.get('illust_id') ?? '0'
    )
}

describe('Pixiv 客户端请求合并与并发上限', () => {
    it('同作品详情并发读取只回源一次，完成后后续读取重新回源', async () => {
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            await gate
            return detailResponse(illustIdOf(input))
        })
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            jitterMs: 0,
            random: () => 0,
            fetchImpl: fetchMock as unknown as typeof fetch,
        })

        const first = client.illustDetail('123')
        const second = client.illustDetail('123')
        await new Promise((resolve) => setTimeout(resolve, 10))
        release()
        const [left, right] = await Promise.all([first, second])
        expect(left.id).toBe('123')
        expect(right.id).toBe('123')
        expect(fetchMock).toHaveBeenCalledTimes(1)

        const third = await client.illustDetail('123')
        expect(third.id).toBe('123')
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('带取消信号的读取不参与合并，避免单个调用方取消影响其它调用方', async () => {
        const fetchMock = vi.fn(async (input: string | URL | Request) =>
            detailResponse(illustIdOf(input)),
        )
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            jitterMs: 0,
            random: () => 0,
            fetchImpl: fetchMock as unknown as typeof fetch,
        })
        const leftController = new AbortController()
        const rightController = new AbortController()
        const [left, right] = await Promise.all([
            client.illustDetail('456', leftController.signal),
            client.illustDetail('456', rightController.signal),
        ])
        expect(left.id).toBe('456')
        expect(right.id).toBe('456')
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('同时在途的请求数不超过 maxConcurrentRequests', async () => {
        let active = 0
        let maxActive = 0
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            active += 1
            maxActive = Math.max(maxActive, active)
            await new Promise((resolve) => setTimeout(resolve, 15))
            active -= 1
            return detailResponse(illustIdOf(input))
        })
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            jitterMs: 0,
            random: () => 0,
            maxConcurrentRequests: 2,
            fetchImpl: fetchMock as unknown as typeof fetch,
        })
        const results = await Promise.all(
            ['1', '2', '3', '4', '5', '6'].map((id) => client.illustDetail(id)),
        )
        expect(results.map((item) => item.id)).toEqual(['1', '2', '3', '4', '5', '6'])
        expect(maxActive).toBe(2)
        expect(fetchMock).toHaveBeenCalledTimes(6)
    })
})
