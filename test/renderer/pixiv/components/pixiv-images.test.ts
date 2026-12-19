import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 当前在途请求数。 */
let inFlight = 0
/** 观察到的最大并发数。 */
let maxInFlight = 0
/** 每个请求的挂起开关。 */
const pending: (() => void)[] = []

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => ({
    cachePixivImage: async (body: { url: string }) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise<void>((resolve) => pending.push(resolve))
        inFlight -= 1
        return {
            url: `pxcache://file/${body.url.split('/').pop() ?? 'x'}`,
            cacheKey: 'k',
            cached: false,
            bytes: 1,
        }
    },
}))

const { clearPixivImageCache, loadPixivImageUrl } =
    await import('../../../../src/renderer/pixiv/components/pixiv-images')

/** 一次性放开所有挂起的请求。 */
function releaseAll(): void {
    while (pending.length > 0) {
        pending.shift()?.()
    }
}

/** 让微任务与计时器推进。 */
async function tick(times = 4): Promise<void> {
    for (let index = 0; index < times; index += 1) {
        await Promise.resolve()
    }
}

describe('pixiv 图片取图并发', () => {
    beforeEach(() => {
        clearPixivImageCache()
        pending.length = 0
        inFlight = 0
        maxInFlight = 0
    })

    it('同时挂出的取图请求不会一次全部打到上游', async () => {
        const requests = Array.from({ length: 10 }, (_item, index) =>
            loadPixivImageUrl(`https://i.pximg.net/${String(index)}.jpg`),
        )
        await tick()

        // 并发上限 4：前 4 个已经发出，其余还在排队。
        expect(maxInFlight).toBe(4)

        // 逐个放行，直到全部完成。
        for (let round = 0; round < 10; round += 1) {
            releaseAll()
            await tick()
        }
        const urls = await Promise.all(requests)
        expect(urls.every((url) => typeof url === 'string')).toBe(true)
        expect(maxInFlight).toBeLessThanOrEqual(4)
    })

    it('同一地址只发一次请求', async () => {
        const first = loadPixivImageUrl('https://i.pximg.net/same.jpg')
        const second = loadPixivImageUrl('https://i.pximg.net/same.jpg')
        await tick()
        expect(pending).toHaveLength(1)
        releaseAll()
        await tick()
        expect(await first).toBe(await second)
    })
})
