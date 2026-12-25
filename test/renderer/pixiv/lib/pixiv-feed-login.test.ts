import { describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { EngineRequestError } from '../../../../src/renderer/util/api/core'

const mocks = vi.hoisted(() => ({
    listPixivFeed: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../src/renderer/pixiv/api/pixiv')>()
    return { ...actual, listPixivFeed: mocks.listPixivFeed }
})

import { usePixivFeedData } from '../../../../src/renderer/pixiv/lib/pixiv-data'

/**
 * 用给定失败原因跑一次在线推荐流读取。
 *
 * @param error 上游失败；null 表示成功
 * @returns 是否需要登录引导
 */
async function needLoginFor(error: EngineRequestError | null): Promise<boolean> {
    if (error === null) {
        mocks.listPixivFeed.mockResolvedValueOnce({ items: [], nextCursor: null })
    } else {
        mocks.listPixivFeed.mockRejectedValueOnce(error)
    }
    const scope = effectScope()
    let data: ReturnType<typeof usePixivFeedData> | undefined
    scope.run(() => {
        data = usePixivFeedData({
            kind: () => 'recommend',
            revision: () => 0,
            configured: () => true,
            active: () => true,
        })
    })
    if (!data) {
        throw new Error('usePixivFeedData 未初始化')
    }
    await data.start()
    expect(data.error.value).not.toBeNull()
    const result = data.needLogin.value
    scope.stop()
    return result
}

describe('在线推荐流登录态判定', () => {
    it('429 限流不提示重新登录', async () => {
        expect(await needLoginFor(new EngineRequestError('RATE_LIMITED', '上游限流'))).toBe(false)
    })

    it('可恢复网络失败不提示重新登录', async () => {
        expect(await needLoginFor(new EngineRequestError('UNAVAILABLE', 'fetch failed'))).toBe(
            false,
        )
    })

    it('参数错误不被当成未登录', async () => {
        expect(await needLoginFor(new EngineRequestError('BAD_REQUEST', '参数错误'))).toBe(false)
    })

    it('明确令牌失效才提示重新登录', async () => {
        expect(
            await needLoginFor(
                new EngineRequestError('UNAUTHORIZED', 'Pixiv 登录已失效，请重新登录'),
            ),
        ).toBe(true)
    })
})
