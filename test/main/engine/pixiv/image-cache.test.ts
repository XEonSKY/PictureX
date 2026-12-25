import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { openPixivDatabase, type AppDatabase } from '../../../helpers/pixiv-test-db'
import { pixivDataDir } from '../../../../src/main/domain/pixiv/paths.ts'
import type { PixivImageEvent } from '../../../../src/renderer/contracts'
import {
    PIXIV_IMAGE_PARTITION_QUOTA_BYTES,
    createPixivImageCache,
    pixivImageCacheKey,
} from '../../../../src/main/domain/pixiv/image-cache.ts'

/** 临时数据目录，逐用例清理。 */
let workDir: string | undefined

/** 索引测试用数据库。 */
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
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
function imageResponse(body: string | Buffer, contentType = 'image/jpeg', status = 200): Response {
    return new Response(typeof body === 'string' ? body : new Uint8Array(body), {
        status,
        headers: { 'content-type': contentType },
    })
}

/**
 * 生成一张真实 PNG；头像/封面会经 sharp 重新编码，假字节无法通过解码。
 *
 * @param width 宽度
 * @param height 高度
 * @returns PNG 字节
 */
async function realImage(width = 160, height = 120): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 3,
            background: { r: 100, g: 120, b: 140 },
        },
    })
        .png()
        .toBuffer()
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
        // 无法解码的上游字节按原样入 pack，扩展名沿用上游类型。
        expect(first.ext).toBe('jpg')
        expect(first.bytes).toBe('image-bytes'.length)
        expect(first.cacheKey).toBe(pixivImageCacheKey(url))
        expect(first.path).toBe(join(pixivDataDir(dataDir), 'thumbs', 'medium.pack'))
        expect(existsSync(first.path)).toBe(true)
        expect(first.urlKey).toBe('thumb/' + pixivImageCacheKey(url))

        const second = await cache.ensure({ partition: 'thumb', url, scope: 'grid-1' })
        expect(second.hit).toBe(true)
        expect(second.path).toBe(first.path)
        expect(calls).toHaveLength(1)
    })

    it('四个分区各自落盘互不干扰：头像/封面进 profile pack', async () => {
        const dataDir = createDataDir()
        const png = await realImage()
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })

        for (const partition of ['thumb', 'avatar', 'cover', 'original'] as const) {
            const entry = await cache.ensure({
                partition,
                url: `https://i.pximg.net/${partition}.jpg`,
            })
            const root =
                partition === 'avatar' || partition === 'cover'
                    ? join(pixivDataDir(dataDir), 'profile')
                    : join(pixivDataDir(dataDir), partition === 'original' ? 'original' : 'thumbs')
            expect(entry.path.startsWith(root)).toBe(true)
            if (partition === 'avatar' || partition === 'cover') {
                expect(entry.ext).toBe('webp')
            }
            expect(entry.urlKey.startsWith(`${partition}/`)).toBe(true)
        }
        expect((await cache.stats()).map((item) => item.entries)).toEqual([1, 0, 1, 1, 1])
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
            partition: 'thumb',
            url: 'https://i.pximg.net/thumb.png',
        })

        expect(entry.ext).toBe('png')
        expect((await cache.read(entry)).toString()).toBe('payload')
    })

    it('头像与封面重新编码为 WebP 并从 pack 读回', async () => {
        const dataDir = createDataDir()
        const png = await realImage(640, 360)
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })

        const avatar = await cache.ensure({
            partition: 'avatar',
            url: 'https://i.pximg.net/avatar.png',
        })
        expect(avatar.ext).toBe('webp')
        expect(avatar.width).toBe(128)
        expect(avatar.height).toBe(128)
        expect((await cache.read(avatar)).subarray(0, 4).toString('ascii')).toBe('RIFF')

        // pack 被删后 probe 不能再报命中，否则签名地址会直接 404。
        rmSync(avatar.path, { force: true })
        expect(cache.probe('avatar', 'https://i.pximg.net/avatar.png')).toBeNull()

        const cover = await cache.ensure({
            partition: 'cover',
            url: 'https://i.pximg.net/cover.png',
        })
        expect(cover.ext).toBe('webp')
        expect(Math.max(cover.width ?? 0, cover.height ?? 0)).toBe(512)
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
    it('超配额按 LRU 淘汰最旧条目，且不淘汰刚写入的', async () => {
        const dataDir = createDataDir()
        const png = await realImage(200, 200)
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        // 先量出单张 WebP 的体积，再用「只够放一张」的配额验证淘汰。
        const probeCache = createPixivImageCache({ dataDir, fetchImpl })
        await probeCache.ensure({
            partition: 'thumb',
            url: 'https://i.pximg.net/sample.jpg',
        })
        // 配额取上游原始体积：足够下载单张，但容纳不下全部 WebP 条目，从而触发淘汰。
        const quota = png.length
        rmSync(join(pixivDataDir(dataDir), 'thumbs'), { recursive: true, force: true })

        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            partitionQuotaBytes: { thumb: quota },
        })
        for (let index = 0; index < 12; index += 1) {
            await cache.ensure({
                partition: 'thumb',
                url: `https://i.pximg.net/${String(index)}.jpg`,
            })
        }

        const entries =
            (await cache.stats()).find((item) => item.partition === 'thumb')?.entries ?? 0
        expect(entries).toBeLessThan(12)
        expect(entries).toBeGreaterThan(0)
        // 最新一张必须保留，最旧的一张应被淘汰。
        expect(cache.probe('thumb', 'https://i.pximg.net/11.jpg')).not.toBeNull()
        expect(cache.probe('thumb', 'https://i.pximg.net/0.jpg')).toBeNull()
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
        expect((await cache.stats()).find((item) => item.partition === 'thumb')?.entries).toBe(1)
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
        expect((await cache.stats()).find((item) => item.partition === 'thumb')?.entries).toBe(0)
    })

    it('enforceQuota 可手动把越界的 pack 压回配额', async () => {
        const dataDir = createDataDir()
        const png = await realImage(200, 200)
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        for (const name of ['a', 'b', 'c']) {
            await cache.ensure({ partition: 'thumb', url: `https://i.pximg.net/${name}.jpg` })
        }
        const before = (await cache.stats()).find((item) => item.partition === 'thumb')?.bytes ?? 0
        expect(before).toBeGreaterThan(0)

        const tight = createPixivImageCache({
            dataDir,
            fetchImpl,
            partitionQuotaBytes: { thumb: Math.floor(before / 2) },
        })
        expect(await tight.enforceQuota()).toBeGreaterThan(0)
        expect(
            (await tight.stats()).find((item) => item.partition === 'thumb')?.bytes ?? 0,
        ).toBeLessThanOrEqual(Math.floor(before / 2))
    })

    it('导出四个分区各自的默认配额常量', () => {
        expect(Object.keys(PIXIV_IMAGE_PARTITION_QUOTA_BYTES).sort()).toEqual([
            'avatar',
            'cover',
            'large',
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

        expect(await cache.remove('thumb', 'https://i.pximg.net/t.jpg')).toBe(target.bytes)
        expect(cache.probe('thumb', 'https://i.pximg.net/t.jpg')).toBeNull()
        // 同分区其它图必须留下：刷新单张不应清空整档缓存。
        expect(cache.probe('thumb', 'https://i.pximg.net/o.jpg')).not.toBeNull()
        expect(existsSync(other.path)).toBe(true)
        // 未缓存时返回 0，不抛错。
        expect(await cache.remove('thumb', 'https://i.pximg.net/none.jpg')).toBe(0)
    })

    it('pack 被删后 ensure 重新回源而不是命中悬空索引', async () => {
        const dataDir = createDataDir()
        const png = await realImage()
        const { fetchImpl, calls } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        const url = 'https://i.pximg.net/relocate.png'

        const first = await cache.ensure({ partition: 'avatar', url })
        expect(calls).toHaveLength(1)
        rmSync(first.path, { force: true })

        const second = await cache.ensure({ partition: 'avatar', url })
        expect(second.hit).toBe(false)
        expect(calls).toHaveLength(2)
        expect((await cache.read(second)).length).toBeGreaterThan(0)
    })

    it('并发写入小配额分区后总占用不超限且保留条目可读', async () => {
        const dataDir = createDataDir()
        const png = await realImage(200, 200)
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl,
            partitionQuotaBytes: { avatar: 4096 },
        })
        const urls = ['a', 'b', 'c', 'd'].map((name) => `https://i.pximg.net/${name}.png`)

        const results = await Promise.allSettled(
            urls.map((url) => cache.ensure({ partition: 'avatar', url })),
        )
        expect(results.some((item) => item.status === 'fulfilled')).toBe(true)
        const stats = (await cache.stats()).find((item) => item.partition === 'avatar')
        expect(stats?.bytes ?? 0).toBeLessThanOrEqual(4096)

        const cached = urls
            .map((url) => cache.probe('avatar', url))
            .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        expect(cached.length).toBeGreaterThan(0)
        for (const entry of cached) {
            expect((await cache.read(entry)).length).toBeGreaterThan(0)
        }
    })

    it('clear 按分区整目录删除', async () => {
        const dataDir = createDataDir()
        const png = await realImage()
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({ dataDir, fetchImpl })
        await cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/t.jpg' })
        const avatar = await cache.ensure({ partition: 'avatar', url: 'https://i.pximg.net/a.jpg' })

        expect(await cache.clear(['thumb'])).toBeGreaterThan(0)
        expect(cache.probe('thumb', 'https://i.pximg.net/t.jpg')).toBeNull()
        expect(existsSync(avatar.path)).toBe(true)
        expect((await cache.stats()).find((item) => item.partition === 'thumb')?.entries).toBe(0)
        expect((await cache.stats()).find((item) => item.partition === 'avatar')?.entries).toBe(1)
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

        // fetching 会随字节进度多次出现；阶段顺序仍按首次跃迁收敛。
        const phases = events.map((event) => event.phase)
        expect(phases.filter((phase, index) => index === 0 || phase !== phases[index - 1])).toEqual(
            ['queued', 'resolving', 'fetching', 'decoding', 'done'],
        )
        expect(phases.filter((phase) => phase === 'fetching').length).toBeGreaterThan(1)
        expect(
            events.some((event) => event.phase === 'fetching' && (event.bytesReceived ?? 0) > 0),
        ).toBe(true)
        for (const event of events) {
            expect(event.type).toBe('pixiv.image')
            expect(event.scope).toBe('grid-1')
            expect(event.cacheKey).toBe(pixivImageCacheKey(url))
            expect(typeof event.at).toBe('number')
        }
        expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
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

    it('下载超时按分区给出中文说明', async () => {
        const dataDir = createDataDir()
        const events: PixivImageEvent[] = []
        const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        const cache = createPixivImageCache({
            dataDir,
            fetchImpl: (async () => {
                throw timeout
            }) as unknown as typeof fetch,
            events: (event) => events.push(event),
        })

        await expect(
            cache.ensure({ partition: 'thumb', url: 'https://i.pximg.net/t.jpg' }),
        ).rejects.toThrow('下载超时（10 秒）')
        expect(events.at(-1)?.error).toBe('下载超时（10 秒）')

        await expect(
            cache.ensure({ partition: 'original', url: 'https://i.pximg.net/o.png?token=SECRET' }),
        ).rejects.toThrow('下载超时（120 秒）')
        expect(events.at(-1)?.error).toBe('下载超时（120 秒）')
        expect(events.at(-1)?.error).not.toContain('SECRET')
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

describe('pixiv 图片缓存失败负缓存', () => {
    it('失败结果在窗口内不重复回源，过期后允许重试', async () => {
        const dataDir = createDataDir()
        let now = 1_000_000
        let calls = 0
        const fetchImpl = (async () => {
            calls += 1
            throw new Error('network timeout')
        }) as unknown as typeof fetch
        const cache = createPixivImageCache({ dataDir, fetchImpl, now: () => now })
        const url = 'https://i.pximg.net/negative-ttl.jpg'

        await expect(cache.ensure({ partition: 'thumb', url })).rejects.toThrow()
        now += 4_000
        await expect(cache.ensure({ partition: 'thumb', url })).rejects.toThrow()
        expect(calls).toBe(1)

        now += 2_000
        await expect(cache.ensure({ partition: 'thumb', url })).rejects.toThrow()
        expect(calls).toBe(2)
    })

    it('大量失败地址超过容量后淘汰最旧条目，避免负缓存无限增长', async () => {
        const dataDir = createDataDir()
        let calls = 0
        const fetchImpl = (async () => {
            calls += 1
            throw new Error('network timeout')
        }) as unknown as typeof fetch
        const cache = createPixivImageCache({ dataDir, fetchImpl, now: () => 1_000_000 })
        const urlOf = (index: number): string => `https://i.pximg.net/overflow-${String(index)}.jpg`

        for (let index = 0; index < 300; index += 1) {
            await expect(cache.ensure({ partition: 'thumb', url: urlOf(index) })).rejects.toThrow()
        }
        const before = calls
        await expect(cache.ensure({ partition: 'thumb', url: urlOf(0) })).rejects.toThrow()
        // 最早的一条已被容量淘汰，应重新回源而不是继续命中负缓存。
        expect(calls).toBe(before + 1)
    })
})

describe('pixiv 图片缓存来源', () => {
    it('头像/封面记 profile，作品图记 online，命中已有行时保留原来源', async () => {
        const dataDir = createDataDir()
        const db = openPixivDatabase(join(dataDir, 'app.db'))
        database = db
        const png = await realImage()
        const { fetchImpl } = countingFetch(() => imageResponse(png, 'image/png'))
        const cache = createPixivImageCache({ dataDir, database: db, fetchImpl })
        const thumbUrl = 'https://i.pximg.net/img/thumb.jpg'
        const largeUrl = 'https://i.pximg.net/img/large.jpg'
        const avatarUrl = 'https://i.pximg.net/img/avatar.png'
        const coverUrl = 'https://i.pximg.net/img/cover.png'
        const originalUrl = 'https://i.pximg.net/img/original.jpg'

        await cache.ensure({ partition: 'thumb', url: thumbUrl })
        await cache.ensure({ partition: 'large', url: largeUrl })
        await cache.ensure({ partition: 'avatar', url: avatarUrl })
        await cache.ensure({ partition: 'cover', url: coverUrl })
        await cache.ensure({ partition: 'original', url: originalUrl })

        const rows = db
            .prepare('SELECT partition, source FROM pixiv_image_cache ORDER BY partition')
            .all() as unknown as { partition: string; source: string }[]
        expect(rows).toEqual([
            { partition: 'avatar', source: 'profile' },
            { partition: 'cover', source: 'profile' },
            { partition: 'large', source: 'online' },
            { partition: 'original', source: 'online' },
            { partition: 'thumb', source: 'online' },
        ])

        // 命中已有文件时只刷新 last_access，不按分区默认值覆盖原来源。
        db.prepare('UPDATE pixiv_image_cache SET source = ? WHERE cache_key = ?').run(
            'local',
            pixivImageCacheKey(thumbUrl),
        )
        await cache.ensure({ partition: 'thumb', url: thumbUrl })
        const thumb = db
            .prepare('SELECT source FROM pixiv_image_cache WHERE cache_key = ?')
            .get(pixivImageCacheKey(thumbUrl)) as { source: string }
        expect(thumb.source).toBe('local')
    })
})
