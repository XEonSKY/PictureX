import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PixivImageEvent } from '@picturex/contracts'
import {
    PIXIV_IMAGE_PARTITION_QUOTA_BYTES,
    createPixivImageCache,
    pixivImageCacheKey,
} from '../../src/backend/image-cache.ts'

/** 临时数据目录，逐用例清理。 */
let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建临时数据目录。
 *
 * @returns 目录路径
 */
function createDataDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-image-cache-'))
    return workDir
}

/**
 * 构造图片响应。
 *
 * @param body 响应体
 * @param contentType 响应类型
 * @param status 状态码
 * @returns 响应
 */
function imageResponse(body: string, contentType = 'image/jpeg', status = 200): Response {
    return new Response(body, { status, headers: { 'content-type': contentType } })
}

/**
 * 构造计数 fetch。
 *
 * @param factory 每次调用的响应工厂
 * @returns fetch 与调用计数
 */
function countingFetch(factory: (url: string) => Response): {
    fetchImpl: typeof fetch
    calls: string[]
} {
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        calls.push(url)
        return factory(url)
    }) as unknown as typeof fetch
    return { fetchImpl, calls }
}

describe('pixiv 图片缓存键', () => {
    it('与既有缓存算法一致：sha256 前 32 位', async () => {
        const { createHash } = await import('node:crypto')
        const url = 'https://i.pximg.net/img/1.jpg'
        expect(pixivImageCacheKey(url)).toBe(
            createHash('sha256').update(url).digest('hex').slice(0, 32),
        )
    })
})

describe('pixiv 图片缓存命中与未命中', () => {
    it('未命中时回源、原子落盘到对应分区，再次访问直接命中不再请求', async () => {
        const dataDir = createDataDir()
        const events: PixivImageEvent[] = []
        const { fetchImpl, calls } = countingFetch(() => imageResponse('image-bytes'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            events: (event) => events.push(event),
        })
        const url = 'https://i.pximg.net/img-master/thumb.jpg'

        const first = await cache.ensure({ partition: 'thumb', url, scope: 'grid-1' })
        expect(first.hit).toBe(false)
        expect(first.partition).toBe('thumb')
        expect(first.ext).toBe('jpg')
        expect(first.bytes).toBe('image-bytes'.length)
        expect(first.cacheKey).toBe(pixivImageCacheKey(url))
        expect(first.path).toBe(
            join(dataDir, 'cache', 'pixiv', 'thumb', `${pixivImageCacheKey(url)}.jpg`),
        )
        expect(existsSync(first.path)).toBe(true)
        expect(
            readdirSync(join(dataDir, 'cache', 'pixiv', 'thumb')).some((name) =>
                name.endsWith('.tmp'),
            ),
        ).toBe(false)

        const second = await cache.ensure({ partition: 'thumb', url, scope: 'grid-1' })
        expect(second.hit).toBe(true)
        expect(second.path).toBe(first.path)
        expect(calls).toHaveLength(1)
    })

    it('四个分区各自落盘互不干扰', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('x'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })

        for (const partition of ['thumb', 'avatar', 'cover', 'original'] as const) {
            const entry = await cache.ensure({
                partition,
                url: `https://i.pximg.net/${partition}.jpg`,
            })
            expect(entry.path.startsWith(join(dataDir, 'cache', 'pixiv', partition))).toBe(true)
        }
        expect(cache.stats().map((item) => item.entries)).toEqual([1, 1, 1, 1])
    })

    it('probe 只查本地，onlyCached 未命中直接报错且不发请求', async () => {
        const dataDir = createDataDir()
        const { fetchImpl, calls } = countingFetch(() => imageResponse('x'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        const url = 'https://i.pximg.net/none.jpg'

        expect(cache.probe('thumb', url)).toBeNull()
        await expect(cache.ensure({ partition: 'thumb', url, onlyCached: true })).rejects.toThrow(
            '本地未缓存',
        )
        expect(calls).toHaveLength(0)
    })

    it('read 返回落盘内容', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('payload', 'image/png'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        const entry = await cache.ensure({
            partition: 'cover',
            url: 'https://i.pximg.net/cover.png',
        })

        expect(entry.ext).toBe('png')
        expect((await cache.read(entry)).toString()).toBe('payload')
    })
})

describe('pixiv 图片缓存白名单', () => {
    it('拒绝图床之外的域名，且不发起请求', async () => {
        const dataDir = createDataDir()
        const { fetchImpl, calls } = countingFetch(() => imageResponse('x'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })

        await expect(
            cache.ensure({ partition: 'thumb', url: 'https://example.com/a.jpg' }),
        ).rejects.toThrow('不在允许的域名内')
        expect(calls).toHaveLength(0)
    })

    it('分区拒绝白名单外的响应类型', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('gif-data', 'image/gif'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })

        await expect(
            cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/a.gif' }),
        ).rejects.toThrow('该分区不接受 gif 类型')
        // 原图分区接受 gif
        const entry = await cache.ensure({
            partition: 'original',
            url: 'https://i.pximg.net/a.gif',
        })
        expect(entry.ext).toBe('gif')
    })

    it('未知类型落成 bin，原图分区接受，缩略图分区拒绝', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('<html>', 'text/html'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })

        await expect(
            cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/a.html' }),
        ).rejects.toThrow('该分区不接受 bin 类型')
        const entry = await cache.ensure({
            partition: 'original',
            url: 'https://i.pximg.net/a.html',
        })
        expect(entry.ext).toBe('bin')
    })
})

describe('pixiv 图片缓存配额与淘汰', () => {
    it('超配额按 LRU 淘汰最旧文件，且不淘汰刚写入的', async () => {
        const dataDir = createDataDir()
        const { fetchImpl, calls } = countingFetch(() => imageResponse('1234567890'))
        // 配额恰好够放两份（每份 10 字节）：第三份写入后必须挤掉最旧的一份。
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            partitionQuotaBytes: { thumb: 20 },
        })

        const first = await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/1.jpg' })
        // 把第一个文件改成很久没访问，它应当先被淘汰
        const past = new Date(Date.now() - 60_000)
        utimesSync(first.path, past, past)

        const second = await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/2.jpg' })
        expect(existsSync(first.path)).toBe(true)
        expect(existsSync(second.path)).toBe(true)
        expect(cache.stats().find((item) => item.partition === 'thumb')?.bytes).toBe(20)

        const third = await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/3.jpg' })
        expect(existsSync(first.path)).toBe(false)
        expect(existsSync(second.path)).toBe(true)
        expect(existsSync(third.path)).toBe(true)
        expect(cache.stats().find((item) => item.partition === 'thumb')?.bytes).toBe(20)
        expect(calls).toHaveLength(3)
    })

    it('分区配额相互独立，淘汰一个分区不影响另一个', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('1234567890'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            // 缩略图配额只够一份，原图配额足够：淘汰缩略图不能连带删原图。
            partitionQuotaBytes: { thumb: 10, original: 1024 },
        })

        const original = await cache.ensure({
            partition: 'original',
            url: 'https://i.pximg.net/o.jpg',
        })
        await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/a.jpg' })
        await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/b.jpg' })

        expect(existsSync(original.path)).toBe(true)
        // 两个 10 字节缩略图写入后各自触发淘汰，最终只留下最新的一张
        expect(cache.stats().find((item) => item.partition === 'thumb')?.entries).toBe(1)
        expect(cache.probe('thumb', 'https://i.pximg.net/b.jpg')).not.toBeNull()
        expect(cache.probe('thumb', 'https://i.pximg.net/a.jpg')).toBeNull()
    })

    it('单张超过分区配额时报错且不落盘', async () => {
        const dataDir = createDataDir()
        const { fetchImpl, calls } = countingFetch(() => imageResponse('1234567890'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            partitionQuotaBytes: { thumb: 5 },
        })

        await expect(
            cache.ensure({
                partition: 'thumb',
                url: 'https://i.pximg.net/big.jpg',
                maxBytes: 8192,
            }),
        ).rejects.toThrow('超过该分区缓存配额')
        expect(calls).toHaveLength(0)
        expect(cache.stats().find((item) => item.partition === 'thumb')?.entries).toBe(0)
    })

    it('enforceQuota 可手动把越界目录压回配额', () => {
        const dataDir = createDataDir()
        const directory = join(dataDir, 'cache', 'pixiv', 'avatar')
        const cache = createPixivImageCache({ dataDir, partitionQuotaBytes: { avatar: 20 } })
        rmSync(directory, { recursive: true, force: true })
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'a.jpg'), '1234567890')
        writeFileSync(join(directory, 'b.jpg'), '1234567890')
        writeFileSync(join(directory, 'c.jpg'), '1234567890')

        expect(cache.stats().find((item) => item.partition === 'avatar')?.bytes).toBe(30)
        expect(cache.enforceQuota()).toBe(1)
        expect(cache.stats().find((item) => item.partition === 'avatar')?.bytes).toBe(20)
    })

    it('导出四个分区各自的默认配额常量', () => {
        expect(Object.keys(PIXIV_IMAGE_PARTITION_QUOTA_BYTES).sort()).toEqual([
            'avatar',
            'cover',
            'original',
            'thumb',
        ])
        expect(PIXIV_IMAGE_PARTITION_QUOTA_BYTES.original).toBeGreaterThan(
            PIXIV_IMAGE_PARTITION_QUOTA_BYTES.avatar,
        )
    })

    it('remove 只删指定地址的缓存文件', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('12345'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        const target = await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/t.jpg' })
        const other = await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/o.jpg' })

        expect(cache.remove('thumb', 'https://i.pximg.net/t.jpg')).toBe(5)
        expect(existsSync(target.path)).toBe(false)
        // 同分区其它图必须留下：刷新单张不应清空整档缓存。
        expect(existsSync(other.path)).toBe(true)
        // 未缓存时返回 0，不抛错。
        expect(cache.remove('thumb', 'https://i.pximg.net/none.jpg')).toBe(0)
    })

    it('clear 按分区整目录删除', async () => {
        const dataDir = createDataDir()
        const { fetchImpl } = countingFetch(() => imageResponse('12345'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        const thumb = await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/t.jpg' })
        const avatar = await cache.ensure({ partition: 'avatar', url: 'https://i.pximg.net/a.jpg' })

        expect(cache.clear(['thumb'])).toBe(5)
        expect(existsSync(thumb.path)).toBe(false)
        expect(existsSync(avatar.path)).toBe(true)
        expect(cache.stats().find((item) => item.partition === 'thumb')?.entries).toBe(0)
    })
})

describe('pixiv 图片缓存事件相位', () => {
    it('未命中按 queued→resolving→fetching→decoding→done 跃迁', async () => {
        const dataDir = createDataDir()
        const events: PixivImageEvent[] = []
        const { fetchImpl } = countingFetch(() => imageResponse('img'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            events: (event) => events.push(event),
        })
        const url = 'https://i.pximg.net/e.jpg'
        await cache.ensure({ partition: 'thumb', url, scope: 'grid-1' })

        expect(events.map((event) => event.phase)).toEqual([
            'queued',
            'resolving',
            'fetching',
            'decoding',
            'done',
        ])
        for (const event of events) {
            expect(event.type).toBe('pixiv.image')
            expect(event.scope).toBe('grid-1')
            expect(event.cacheKey).toBe(pixivImageCacheKey(url))
            expect(typeof event.at).toBe('number')
        }
        expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
        expect(events[0]?.progress).toBeNull()
        expect(events.at(-1)?.progress).toBe(1)
    })

    it('命中不发事件', async () => {
        const dataDir = createDataDir()
        const events: PixivImageEvent[] = []
        const { fetchImpl } = countingFetch(() => imageResponse('img'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            events: (event) => events.push(event),
        })
        const url = 'https://i.pximg.net/hit.jpg'
        await cache.ensure({ partition: 'thumb', url })
        events.length = 0

        await cache.ensure({ partition: 'thumb', url })
        expect(events).toHaveLength(0)
    })

    it('失败时最后一个相位是 failed 且带脱敏后的原因', async () => {
        const dataDir = createDataDir()
        const events: PixivImageEvent[] = []
        const { fetchImpl } = countingFetch(() => imageResponse('boom', 'text/html', 500))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            events: (event) => events.push(event),
        })
        await expect(
            cache.ensure({ partition: 'cover', url: 'https://i.pximg.net/f.jpg?token=SECRET' }),
        ).rejects.toThrow('HTTP 500')

        const last = events.at(-1)
        expect(last?.phase).toBe('failed')
        expect(last?.error).toContain('HTTP 500')
        expect(last?.error).not.toContain('SECRET')
        expect(events.map((event) => event.phase)).not.toContain('done')
    })

    it('单张超配额时只发 failed，不回源', async () => {
        const dataDir = createDataDir()
        const events: PixivImageEvent[] = []
        const { fetchImpl, calls } = countingFetch(() => imageResponse('1234567890'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            partitionQuotaBytes: { avatar: 4096 },
            events: (event) => events.push(event),
        })
        await expect(
            cache.ensure({ partition: 'avatar', url: 'https://i.pximg.net/a.jpg', maxBytes: 8192 }),
        ).rejects.toThrow('缓存配额')
        expect(events.map((event) => event.phase)).toEqual(['failed'])
        expect(calls).toHaveLength(0)
    })
})
