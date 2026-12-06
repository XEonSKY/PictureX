import { describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import {
    usePixivThumb,
    type UsePixivThumbResult,
} from '../../../../src/renderer/components/pixiv/use-pixiv-thumb'

vi.mock('../../../../src/renderer/components/pixiv/pixiv-images', () => ({
    cachedPixivImageUrl: (): string | null => null,
    forgetPixivImageFailure: (): void => {},
    isPixivImageFailed: (): boolean => false,
    loadPixivImageUrl: async (): Promise<string> => 'pxcache://remote-thumb',
    pixivImagePhase: (): null => null,
    subscribePixivImagePhase: (): (() => void) => () => {},
}))

/**
 * 在独立作用域里挂载取图状态。
 *
 * @param localUrl 本地封面地址
 * @param remoteUrl 上游封面地址
 * @returns 组合式函数返回值与销毁函数
 */
function mountThumb(
    localUrl: string | null,
    remoteUrl: string | null,
): { thumb: UsePixivThumbResult; stop: () => void } {
    const scope = effectScope()
    const thumb = scope.run(() =>
        usePixivThumb({
            localUrl: () => localUrl,
            remoteUrl: () => remoteUrl,
            eager: () => true,
            root: () => null,
        }),
    ) as UsePixivThumbResult
    return { thumb, stop: () => scope.stop() }
}

/** 让挂起的 Promise 推进到下一轮微任务。 */
async function flush(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
}

describe('pixiv 封面取图', () => {
    it('本地封面可用时直接使用，不联网', async () => {
        const { thumb, stop } = mountThumb('pxasset://local', 'https://i.pximg.net/a.jpg')
        expect(thumb.src.value).toBe('pxasset://local')
        stop()
    })

    it('本地封面加载失败时回落到上游代理', async () => {
        const { thumb, stop } = mountThumb('pxasset://broken', 'https://i.pximg.net/a.jpg')
        expect(thumb.src.value).toBe('pxasset://broken')

        thumb.onError()
        await flush()

        // 本地缩略图 404（索引待重建、pack 缺失）不能让整张封面空着。
        expect(thumb.src.value).toBe('pxcache://remote-thumb')
        stop()
    })

    it('没有上游地址时失败态保留重试入口', async () => {
        const { thumb, stop } = mountThumb('pxasset://broken', null)
        thumb.onError()
        await flush()
        expect(thumb.src.value).toBeNull()
        expect(thumb.status.value).toBe('error')
        stop()
    })
})
