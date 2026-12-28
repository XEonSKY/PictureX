import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    closeAllPixivCacheDatabases,
    openPixivCacheConnection,
} from '../../../../src/main/domain/pixiv/cache-db.ts'
import {
    createPixivImageCache,
    resetPixivImageNetworkBreaker,
    type PixivImageCacheOptions,
} from '../../../../src/main/domain/pixiv/image-cache.ts'
import { stopProfileImageAccessFlush } from '../../../../src/main/domain/pixiv/profile-pack.ts'

const dirs: string[] = []

afterEach(() => {
    resetPixivImageNetworkBreaker()
    stopProfileImageAccessFlush()
    closeAllPixivCacheDatabases()
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/** 最小 JPEG 字节：original 分区原样入库，不需要解码。 */
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])

/**
 * 构造一张合法图片响应。
 *
 * @returns fetch 响应
 */
function jpegResponse(): Response {
    return new Response(JPEG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
    })
}

/**
 * 建一个临时目录与缓存实例。
 *
 * @param options 覆盖的缓存选项
 * @returns 数据目录与缓存实例
 */
function makeCache(options: Partial<PixivImageCacheOptions> = {}): {
    dir: string
    cache: ReturnType<typeof createPixivImageCache>
} {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-image-cache-'))
    dirs.push(dir)
    return { dir, cache: createPixivImageCache({ dataDir: dir, ...options }) }
}

/**
 * 等待条件成立（按微任务/宏任务轮询）。
 *
 * @param predicate 条件
 * @param timeoutMs 超时毫秒
 * @returns 无
 * @throws {Error} 超时仍未成立时抛出
 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const startedAt = Date.now()
    while (!predicate()) {
        if (Date.now() - startedAt > timeoutMs) {
            throw new Error('等待条件超时')
        }
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
}

describe('Pixiv 图片缓存管线', () => {
    it('下载写入 pack 后延迟合并索引写，命中刷新按 1 小时节流', async () => {
        const fetchMock = vi.fn(async () => jpegResponse())
        const { dir, cache } = makeCache({ fetchImpl: fetchMock as unknown as typeof fetch })
        const url = 'https://i.pximg.net/img/abc_p0.jpg'

        const first = await cache.ensure({ partition: 'original', url })
        expect(first.hit).toBe(false)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(cache.probe('original', url)?.cacheKey).toBe(first.cacheKey)

        // 索引写先进入内存队列：未 flush 前库里仍是 putProfileImage 写入的空 url。
        const db = openPixivCacheConnection(dir)
        const before = db
            .prepare('SELECT url FROM original WHERE cache_key = ?')
            .get(first.cacheKey) as { url: string }
        expect(before.url).toBe('')
        expect(cache.flushWrites()).toBe(1)
        const row = db
            .prepare('SELECT url, ext, source FROM original WHERE cache_key = ?')
            .get(first.cacheKey) as { url: string; ext: string; source: string }
        expect(row).toEqual({ url, ext: 'jpg', source: 'online' })

        // 命中不回源，命中写排入队列并落库。
        const hit = await cache.ensure({ partition: 'original', url })
        expect(hit.hit).toBe(true)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(cache.flushWrites()).toBe(1)
        const hitAgain = await cache.ensure({ partition: 'original', url })
        expect(hitAgain.hit).toBe(true)
        // 1 小时内重复命中不再写索引。
        expect(cache.flushWrites()).toBe(0)
    })

    it('同键并发下载只回源一次', async () => {
        let release: (response: Response) => void = () => undefined
        const gate = new Promise<Response>((resolve) => {
            release = resolve
        })
        const fetchMock = vi.fn(() => gate)
        const { cache } = makeCache({ fetchImpl: fetchMock as unknown as typeof fetch })
        const url = 'https://i.pximg.net/img/same_p0.jpg'

        const pending = [
            cache.ensure({ partition: 'original', url }),
            cache.ensure({ partition: 'original', url }),
        ]
        await waitFor(() => fetchMock.mock.calls.length === 1)
        release(jpegResponse())
        const [left, right] = await Promise.all(pending)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(left?.cacheKey).toBeDefined()
        expect(left?.cacheKey).toBe(right?.cacheKey)
    })

    it('全局并发不超过 4，交互请求优先于后台请求拿到名额', async () => {
        const started: string[] = []
        const releases = new Map<string, () => void>()
        let active = 0
        let maxActive = 0
        const fetchImpl = (input: string | URL | Request): Promise<Response> => {
            const key = String(input)
            started.push(key)
            active += 1
            maxActive = Math.max(maxActive, active)
            return new Promise<Response>((resolve) => {
                releases.set(key, () => {
                    active -= 1
                    resolve(jpegResponse())
                })
            })
        }
        const { cache } = makeCache({ fetchImpl: fetchImpl as unknown as typeof fetch })
        const urlOf = (name: string): string => `https://i.pximg.net/img/${name}.jpg`
        /** 释放当前所有在途请求，直到全部任务结束。 */
        const drain = async (tasks: Promise<unknown>[]): Promise<void> => {
            let settled = false
            void Promise.allSettled(tasks).then(() => {
                settled = true
            })
            for (let round = 0; round < 50 && !settled; round += 1) {
                await new Promise((resolve) => setTimeout(resolve, 5))
                for (const [key, finish] of [...releases]) {
                    releases.delete(key)
                    finish()
                }
            }
            await Promise.allSettled(tasks)
        }

        // 6 张并发：同时在途的下载始终不超过 4。
        const burst = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) =>
            cache.ensure({ partition: 'original', url: urlOf(name) }),
        )
        await waitFor(() => started.length === 4)
        expect(started).toHaveLength(4)
        await drain(burst)
        expect(maxActive).toBeLessThanOrEqual(4)

        // 用 4 个交互请求占满名额，再依次排入后台与交互：交互先拿到释放的名额。
        started.length = 0
        const blockers = ['base-1', 'base-2', 'base-3', 'base-4'].map((name) =>
            cache.ensure({ partition: 'original', url: urlOf(name) }),
        )
        await waitFor(() => started.length === 4)
        const backgroundUrl = urlOf('background')
        const interactiveUrl = urlOf('interactive')
        const background = cache.ensure({
            partition: 'original',
            url: backgroundUrl,
            priority: 'background',
        })
        const interactive = cache.ensure({ partition: 'original', url: interactiveUrl })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(started).not.toContain(backgroundUrl)
        expect(started).not.toContain(interactiveUrl)

        releases.get(urlOf('base-1'))?.()
        releases.delete(urlOf('base-1'))
        await waitFor(() => started.includes(interactiveUrl))
        expect(started).not.toContain(backgroundUrl)

        releases.get(urlOf('base-2'))?.()
        releases.delete(urlOf('base-2'))
        await waitFor(() => started.includes(backgroundUrl))
        await drain([...blockers, background, interactive])
    })

    it('限流/网络失败按指数退避，成功后退避清零', async () => {
        let clock = 1_000_000
        let shouldFail = true
        const fetchMock = vi.fn(async () => {
            if (shouldFail) {
                throw new Error('fetch failed')
            }
            return jpegResponse()
        })
        const { cache } = makeCache({
            fetchImpl: fetchMock as unknown as typeof fetch,
            now: () => clock,
        })
        const url = 'https://i.pximg.net/img/retry.jpg'

        await expect(cache.ensure({ partition: 'original', url })).rejects.toThrow('fetch failed')
        expect(fetchMock).toHaveBeenCalledTimes(1)
        // 退避窗口内直接返回同一失败原因，不再回源。
        await expect(cache.ensure({ partition: 'original', url })).rejects.toThrow('fetch failed')
        expect(fetchMock).toHaveBeenCalledTimes(1)

        // 5 秒后允许重试；再次失败后窗口翻倍到 10 秒。
        clock += 5_000
        await expect(cache.ensure({ partition: 'original', url })).rejects.toThrow('fetch failed')
        expect(fetchMock).toHaveBeenCalledTimes(2)
        clock += 5_000
        await expect(cache.ensure({ partition: 'original', url })).rejects.toThrow('fetch failed')
        expect(fetchMock).toHaveBeenCalledTimes(2)
        clock += 5_000
        await expect(cache.ensure({ partition: 'original', url })).rejects.toThrow('fetch failed')
        expect(fetchMock).toHaveBeenCalledTimes(3)

        // 成功一次后清掉退避记录，后续同类失败从 5 秒重新计。
        shouldFail = false
        clock += 60_000
        const recovered = await cache.ensure({ partition: 'original', url })
        expect(recovered.hit).toBe(false)
        expect(fetchMock).toHaveBeenCalledTimes(4)
        cache.flushWrites()
    })

    it('连续网络失败触发熔断快速降级，已缓存图片仍可命中', async () => {
        let clock = 5_000_000
        let networkDown = false
        const fetchMock = vi.fn(async () => {
            if (networkDown) {
                throw new Error('fetch failed')
            }
            return jpegResponse()
        })
        const { cache } = makeCache({
            fetchImpl: fetchMock as unknown as typeof fetch,
            now: () => clock,
        })
        const cachedUrl = 'https://i.pximg.net/img/cached.jpg'
        const cached = await cache.ensure({ partition: 'original', url: cachedUrl })
        cache.flushWrites()

        networkDown = true
        for (let index = 0; index < 6; index += 1) {
            await expect(
                cache.ensure({
                    partition: 'original',
                    url: `https://i.pximg.net/img/fail-${String(index)}.jpg`,
                }),
            ).rejects.toThrow('fetch failed')
        }
        expect(fetchMock).toHaveBeenCalledTimes(7)

        // 熔断打开：新图不再发起下载，直接快速失败。
        await expect(
            cache.ensure({ partition: 'original', url: 'https://i.pximg.net/img/new.jpg' }),
        ).rejects.toThrow('网络暂不可用')
        expect(fetchMock).toHaveBeenCalledTimes(7)

        // 断网期间已缓存的图片仍可正常读取。
        const hit = await cache.ensure({ partition: 'original', url: cachedUrl })
        expect(hit.hit).toBe(true)
        expect(hit.cacheKey).toBe(cached.cacheKey)

        // 冷却 10 秒后恢复；成功下载会清零熔断状态。
        clock += 10_000
        networkDown = false
        const recovered = await cache.ensure({
            partition: 'original',
            url: 'https://i.pximg.net/img/new.jpg',
        })
        expect(recovered.hit).toBe(false)
        cache.flushWrites()
    })

    it('声明长度的响应走定长缓冲读取，超限响应在读取阶段被中止', async () => {
        const declared = new Response(JPEG_BYTES, {
            status: 200,
            headers: {
                'content-type': 'image/jpeg',
                'content-length': String(JPEG_BYTES.byteLength),
            },
        })
        const fetchMock = vi.fn(async () => declared)
        const { cache } = makeCache({ fetchImpl: fetchMock as unknown as typeof fetch })
        const entry = await cache.ensure({
            partition: 'original',
            url: 'https://i.pximg.net/img/declared.jpg',
        })
        const bytes = await cache.read(entry)
        expect(new Uint8Array(bytes)).toEqual(JPEG_BYTES)
        cache.flushWrites()

        const tooBigFetch = vi.fn(
            async () =>
                new Response(new Uint8Array(32), {
                    status: 200,
                    headers: { 'content-type': 'image/jpeg' },
                }),
        )
        const second = makeCache({ fetchImpl: tooBigFetch as unknown as typeof fetch })
        await expect(
            second.cache.ensure({
                partition: 'original',
                url: 'https://i.pximg.net/img/big-body.jpg',
                maxBytes: 8,
            }),
        ).rejects.toThrow('远程图片超过 8 字节上限')
        expect(second.cache.probe('original', 'https://i.pximg.net/img/big-body.jpg')).toBeNull()
    })

    it('单张超过配额直接拒绝且不发请求', async () => {
        const fetchMock = vi.fn(async () => jpegResponse())
        const { cache } = makeCache({
            fetchImpl: fetchMock as unknown as typeof fetch,
            partitionQuotaBytes: { original: 1024 },
        })
        await expect(
            cache.ensure({
                partition: 'original',
                url: 'https://i.pximg.net/img/big.jpg',
                maxBytes: 2048,
            }),
        ).rejects.toThrow('单张图片体积超过该分区缓存配额')
        expect(fetchMock).not.toHaveBeenCalled()
    })
})
