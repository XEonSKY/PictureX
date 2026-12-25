/**
 * Pixiv 缓存与补全路由冒烟：/pixiv/image 走四分区缓存、/pixiv/cache 统计与按分区清理、
 * /albums/:albumId/pixiv/restore 起后台任务并返回 taskId。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { waitForValue } from '../../../helpers/async'
import sharp from 'sharp'
import { pixivDataDir } from '../../../../src/main/domain/pixiv/paths.ts'
import {
    createEngine,
    configVersion,
    defaultSettings,
    type Engine,
} from '../../../helpers/pixiv-engine'
import type { EngineEvent } from '../../../../src/renderer/contracts'
import { commandRequest } from '../../../helpers/command-request'

/**
 * 读取缩略图 pack 的索引条目数。
 *
 * @param thumbDir 缩略图 pack 目录
 * @returns 条目数；索引缺失时为 0
 */
function cache_thumbEntries(thumbDir: string): number {
    const dbPath = join(thumbDir, 'profile-index.db')
    if (!existsSync(dbPath)) {
        return 0
    }
    const db = new DatabaseSync(dbPath)
    try {
        const row = db.prepare("SELECT value FROM profile_index WHERE kind = 'thumb'").get() as
            { value: string } | undefined
        return row === undefined
            ? 0
            : Object.keys((JSON.parse(row.value) as { items: Record<string, unknown> }).items)
                  .length
    } finally {
        db.close()
    }
}

let engine: Engine | undefined
let dataDir: string | undefined
const originalFetch = globalThis.fetch

/**
 * 创建关闭镜像探测的临时引擎。
 *
 * @param events 事件回调，缺省丢弃
 * @returns 引擎实例
 */
async function createTempEngine(events?: (event: EngineEvent) => void): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-cache-route-'))
    writeFileSync(
        join(dataDir, 'config.json'),
        // 固定官方源并关闭代理：否则机器上的 HTTP_PROXY 会让请求绕过 fetch 桩。
        JSON.stringify({
            version: configVersion,
            dataDir: null,
            settings: { ...defaultSettings, proxyMode: 'none' },
        }),
    )
    engine = await createEngine({
        dataDir,
        seedSample: false,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        ...(events ? { events } : {}),
    })
    return engine
}

/**
 * 构造请求信封。
 *
 * @param path 路径
 * @param method 请求方法
 * @param body 请求体
 * @returns 信封
 */
function request(command: string, input: { params?: Record<string, string>; body?: unknown } = {}) {
    return commandRequest(command, { id: 'req-pixiv-cache', ...input })
}

/**
 * 替换全局 fetch，记录请求地址。
 *
 * @param handler 响应工厂
 * @returns 请求地址数组
 */
function stubFetch(handler: () => Response): string[] {
    const calls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : String(input)
        calls.push(url)
        return handler()
    }) as unknown as typeof fetch
    return calls
}

afterEach(() => {
    globalThis.fetch = originalFetch
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
})

describe('/pixiv/image 四分区缓存', () => {
    it('首次未命中回源落盘，再次命中且返回 cacheKey/cached/bytes', async () => {
        const calls = stubFetch(
            () => new Response('image-bytes', { headers: { 'content-type': 'image/jpeg' } }),
        )
        const created = await createTempEngine()
        const body = { url: 'https://i.pximg.net/img-master/thumb.jpg', usage: 'thumb' }

        const first = await created.handle(request('proxyPixivImage', { body }))
        // 0 次说明请求被环境代理接管，测试结论不可信。
        expect(calls.length).toBeGreaterThan(0)
        expect(first.ok).toBe(true)
        if (!first.ok) {
            return
        }
        const firstData = first.data as {
            url: string
            cacheKey: string
            cached: boolean
            bytes: number
        }
        expect(firstData.cached).toBe(false)
        expect(firstData.bytes).toBe('image-bytes'.length)
        expect(firstData.cacheKey).toMatch(/^[0-9a-f]{32}$/)
        expect(firstData.url).toContain('pxcache://')
        expect(calls).toHaveLength(1)

        const second = await created.handle(request('proxyPixivImage', { body }))
        expect(second.ok).toBe(true)
        if (!second.ok) {
            return
        }
        const secondData = second.data as { cacheKey: string; cached: boolean; bytes: number }
        expect(secondData.cached).toBe(true)
        expect(secondData.cacheKey).toBe(firstData.cacheKey)
        expect(secondData.bytes).toBe(firstData.bytes)
        expect(calls).toHaveLength(1)
    })

    it('usage=original 落 original 分区而非 thumb', async () => {
        stubFetch(() => new Response('big', { headers: { 'content-type': 'image/png' } }))
        const created = await createTempEngine()
        const response = await created.handle(
            request('proxyPixivImage', {
                body: { url: 'https://i.pximg.net/img-original/a.png', usage: 'original' },
            }),
        )
        expect(response.ok).toBe(true)
        const dir = dataDir ?? ''
        expect(existsSync(join(pixivDataDir(dir), 'original', 'original.pack'))).toBe(true)
        expect(existsSync(join(pixivDataDir(dir), 'thumbs'))).toBe(false)
    })

    it('refresh=true 重新回源而非命中旧图', async () => {
        const calls = stubFetch(
            () => new Response('image-bytes', { headers: { 'content-type': 'image/jpeg' } }),
        )
        const created = await createTempEngine()
        const body = { url: 'https://i.pximg.net/img/refresh.jpg', usage: 'thumb' }
        await created.handle(request('proxyPixivImage', { body }))
        const refreshed = await created.handle(
            request('proxyPixivImage', { body: { ...body, refresh: true } }),
        )
        expect(refreshed.ok).toBe(true)
        if (!refreshed.ok) {
            return
        }
        expect((refreshed.data as { cached: boolean }).cached).toBe(false)
        expect(calls).toHaveLength(2)
    })

    it('刷新事件按 pixiv.image 推到渲染层', async () => {
        stubFetch(() => new Response('image-bytes', { headers: { 'content-type': 'image/jpeg' } }))
        const seen: string[] = []
        const created = await createTempEngine((event) => {
            if (event.type === 'pixiv.image') {
                seen.push(event.phase)
            }
        })
        await created.handle(
            request('proxyPixivImage', {
                body: { url: 'https://i.pximg.net/img/event.jpg', usage: 'thumb' },
            }),
        )
        expect(seen).toContain('done')
    })

    it('非 Pixiv 域名按 BAD_REQUEST 拒绝', async () => {
        const created = await createTempEngine()
        const response = await created.handle(
            request('proxyPixivImage', { body: { url: 'https://example.com/a.jpg' } }),
        )
        expect(response.ok).toBe(false)
        if (response.ok) {
            return
        }
        expect(response.error.code).toBe('BAD_REQUEST')
    })
})

describe('/pixiv/cache 统计与清理', () => {
    it('统计恒返回四个分区键，未落盘时为 0', async () => {
        const created = await createTempEngine()
        const response = await created.handle(request('readPixivCacheStats'))
        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        const data = response.data as {
            bytes: Record<string, number>
            files: Record<string, number>
            totalBytes: number
            measuredAt: number
        }
        expect(Object.keys(data.bytes).sort()).toEqual([
            'avatar',
            'cover',
            'large',
            'original',
            'thumb',
        ])
        expect(Object.keys(data.files).sort()).toEqual([
            'avatar',
            'cover',
            'large',
            'original',
            'thumb',
        ])
        expect(data.totalBytes).toBe(0)
        expect(data.measuredAt).toBeGreaterThan(0)
    })

    it('按分区清理只删勾选分区，其余保留', async () => {
        // 头像会经 sharp 重新编码进 profile pack，必须给真实图片字节。
        const png = await sharp({
            create: {
                width: 160,
                height: 160,
                channels: 3,
                background: { r: 90, g: 110, b: 130 },
            },
        })
            .png()
            .toBuffer()
        stubFetch(() => new Response(png, { headers: { 'content-type': 'image/png' } }))
        const created = await createTempEngine()
        await created.handle(
            request('proxyPixivImage', {
                body: { url: 'https://i.pximg.net/img/thumb.jpg', usage: 'thumb' },
            }),
        )
        await created.handle(
            request('proxyPixivImage', {
                body: { url: 'https://i.pximg.net/img/avatar.jpg', usage: 'avatar' },
            }),
        )
        const dir = dataDir ?? ''
        // 缩略图进 pack；头像仍是独立的 profile pack。
        expect(existsSync(join(pixivDataDir(dir), 'thumbs', 'medium.pack'))).toBe(true)
        expect(existsSync(join(pixivDataDir(dir), 'profile', 'avatar.pack'))).toBe(true)

        const cleared = await created.handle(
            request('clearPixivCache', { body: { partitions: ['thumb'] } }),
        )
        expect(cleared.ok).toBe(true)
        if (!cleared.ok) {
            return
        }
        const result = cleared.data as { removedBytes: number; removedEntries: number }
        expect(result.removedEntries).toBe(1)
        expect(result.removedBytes).toBeGreaterThan(0)
        expect(cache_thumbEntries(join(pixivDataDir(dir), 'thumbs'))).toBe(0)
        expect(existsSync(join(pixivDataDir(dir), 'profile', 'avatar.pack'))).toBe(true)
    })

    it('清理非法分区按 BAD_REQUEST 拒绝', async () => {
        const created = await createTempEngine()
        const response = await created.handle(
            request('clearPixivCache', { body: { partitions: ['remote'] } }),
        )
        expect(response.ok).toBe(false)
    })
})

describe('/albums/:albumId/pixiv/restore 起任务', () => {
    it('返回 taskId 并把补全挂到任务中心', async () => {
        const created = await createTempEngine()
        const response = await created.handle(
            request('restoreMissingPixiv', {
                params: { albumId: '0a1b2c3d4e5f' },
                body: { target: 'thumb' },
            }),
        )
        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        const { taskId } = response.data as { taskId: string }
        expect(typeof taskId).toBe('string')
        const task = await created.handle(request('getTask', { params: { taskId } }))
        expect(task.ok).toBe(true)
        if (!task.ok) {
            return
        }
        expect((task.data as { type: string }).type).toBe('pixiv-restore')
    })

    it('相册不存在时任务落到 failed，不会停在运行中', async () => {
        const created = await createTempEngine()
        const response = await created.handle(
            request('restoreMissingPixiv', {
                params: { albumId: '0a1b2c3d4e5f' },
                body: { target: 'thumb' },
            }),
        )
        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        const { taskId } = response.data as { taskId: string }
        const status = await waitForValue(
            async () => {
                const task = await created.handle(request('getTask', { params: { taskId } }))
                if (!task.ok) {
                    return null
                }
                const value = (task.data as { status: string }).status
                return value === 'failed' || value === 'completed' || value === 'cancelled'
                    ? value
                    : null
            },
            { timeoutMs: 20_000, message: '任务超时' },
        )
        expect(status).toBe('failed')
    })
})
