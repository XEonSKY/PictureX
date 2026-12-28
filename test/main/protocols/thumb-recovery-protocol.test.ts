import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppDatabase } from '../../../src/main/data/database/index.ts'
import type { KernelResponse } from '../../../src/renderer/contracts/index.ts'
import { signMediaUrl } from '../../../src/renderer/contracts/media-url.ts'

const captured = vi.hoisted(() => ({
    handler: null as ((request: Request) => Promise<Response>) | null,
}))

vi.mock('electron', () => ({
    protocol: {
        handle: (_scheme: string, handler: (request: Request) => Promise<Response>) => {
            captured.handler = handler
        },
    },
}))

const { registerMediaProtocol } = await import('../../../src/main/protocols/media.ts')
const { putThumb } = await import('../../../src/main/data/media/thumbs/cache.ts')
const { invalidateFdPool } = await import('../../../src/main/data/io/fd-pool.ts')
const { closeAllThumbsDatabases, openThumbsCacheDatabase } =
    await import('../../../src/main/data/database/thumbs.ts')
const { invalidateThumbIndex } = await import('../../../src/main/data/media/thumbs/thumb-index.ts')
const { resetThumbAccesses } = await import('../../../src/main/data/media/thumbs/access-lru.ts')
const { ensureThumbnailCapacity } = await import('../../../src/main/data/media/thumbs/quota.ts')
const { clearStorageCache } = await import('../../../src/main/system/storage.ts')
const { thumbPackPath } = await import('../../../src/main/data/media/thumbs/paths.ts')
const { clearThumbByteCache } = await import('../../../src/main/data/media/thumbs/byte-lru.ts')

const dirs: string[] = []
const secret = '0123456789abcdef0123456789abcdef'

afterEach(async () => {
    await invalidateFdPool()
    closeAllThumbsDatabases()
    invalidateThumbIndex()
    clearThumbByteCache()
    resetThumbAccesses()
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-recovery-'))
    dirs.push(root)
    const dataDir = join(root, 'data')
    const cacheRoot = join(dataDir, 'cache')
    const calls: string[] = []
    registerMediaProtocol({
        mediaSecret: secret,
        resolveEngineDataDir: () => dataDir,
        invoke: async (envelope): Promise<KernelResponse<unknown>> => {
            calls.push(envelope.command)
            const { albumId, seq, size } = envelope.params
            await putThumb({
                cacheRoot,
                albumId: Number(albumId),
                assetSeq: Number(seq),
                size: Number(size) as 256,
                data: Buffer.from(`generated-${String(seq)}`),
                fingerprint: 'f',
            })
            return {
                ok: true,
                data: {
                    bytes: new Uint8Array([1]),
                    revision: 'generated',
                    fallback: false,
                    size: Number(size),
                },
            }
        },
    })
    const handler = captured.handler
    if (handler === null) {
        throw new Error('媒体协议处理器未注册')
    }
    const request = (seq: number, size = 256): Promise<Response> =>
        handler(
            new Request(
                signMediaUrl(secret, {
                    kind: 'thumb',
                    albumId: 1,
                    seq,
                    size,
                    rev: 'old',
                }),
            ),
        )
    return { root, dataDir, cacheRoot, calls, request }
}

describe('pxasset 缩略图按需恢复', () => {
    it('缓存清空、配额淘汰、pack 缺失后的首请求均可重新生成并恢复 200', async () => {
        const { dataDir, cacheRoot, calls, request } = setup()
        const first = await request(7)
        expect(first.status).toBe(200)
        expect(await first.text()).toBe('generated-7')
        expect(calls).toHaveLength(1)

        await clearStorageCache({} as AppDatabase, dataDir, ['thumb'])
        const afterClear = await request(7)
        expect(afterClear.status).toBe(200)
        expect(calls).toHaveLength(2)

        resetThumbAccesses()
        await ensureThumbnailCapacity(cacheRoot, 1, 1)
        const countAfterEvict = (
            openThumbsCacheDatabase(cacheRoot)
                .prepare('SELECT COUNT(*) AS count FROM thumbs')
                .get() as { count: number }
        ).count
        expect(countAfterEvict).toBe(0)
        const afterEvict = await request(7)
        expect(afterEvict.status).toBe(200)
        expect(calls).toHaveLength(3)

        await invalidateFdPool(thumbPackPath(cacheRoot, 256, 0))
        clearThumbByteCache()
        unlinkSync(thumbPackPath(cacheRoot, 256, 0))
        const afterMissingPack = await request(7)
        expect(afterMissingPack.status).toBe(200)
        expect(calls).toHaveLength(4)
    })

    it('并发同 key 只触发一次生成', async () => {
        const { calls, request } = setup()
        const responses = await Promise.all([request(8), request(8), request(8), request(8)])
        expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200])
        expect(calls).toHaveLength(1)
    })

    it('生成失败返回 404 no-store 并靠负缓存挡住短时间重试', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-fail-'))
        dirs.push(root)
        const dataDir = join(root, 'data')
        let calls = 0
        registerMediaProtocol({
            mediaSecret: secret,
            resolveEngineDataDir: () => dataDir,
            invoke: async (): Promise<KernelResponse<unknown>> => {
                calls += 1
                return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }
            },
        })
        const handler = captured.handler
        if (handler === null) throw new Error('媒体协议处理器未注册')
        const url = signMediaUrl(secret, { kind: 'thumb', albumId: 1, seq: 9, size: 256 })
        const first = await handler(new Request(url))
        expect(first.status).toBe(404)
        expect(first.headers.get('cache-control')).toBe('no-store')
        expect(calls).toBe(1)
        const second = await handler(new Request(url))
        expect(second.status).toBe(404)
        expect(second.headers.get('cache-control')).toBe('no-store')
        expect(calls).toBe(1)
    })

    it('浏览器取消缩略图请求时向内核传播取消，且不把取消写进负缓存', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-abort-'))
        dirs.push(root)
        const dataDir = join(root, 'data')
        const cacheRoot = join(dataDir, 'cache')
        let calls = 0
        let lastId = ''
        let cancelId: string | null = null
        let finish: ((response: KernelResponse<unknown>) => void) | null = null
        registerMediaProtocol({
            mediaSecret: secret,
            resolveEngineDataDir: () => dataDir,
            invoke: (envelope): Promise<KernelResponse<unknown>> => {
                calls += 1
                lastId = envelope.id
                if (calls === 1) {
                    return new Promise<KernelResponse<unknown>>((resolve) => {
                        finish = resolve
                    })
                }
                const { albumId, seq, size } = envelope.params
                return putThumb({
                    cacheRoot,
                    albumId: Number(albumId),
                    assetSeq: Number(seq),
                    size: Number(size) as 256,
                    data: Buffer.from(`after-cancel-${String(seq)}`),
                    fingerprint: 'f',
                }).then(() => ({
                    ok: true,
                    data: {
                        bytes: new Uint8Array([1]),
                        revision: 'generated',
                        fallback: false,
                        size: Number(size),
                    },
                }))
            },
            cancel: (id) => {
                cancelId = id
                finish?.({ ok: false, error: { code: 'UNAVAILABLE', message: 'cancelled' } })
            },
        })
        const handler = captured.handler
        if (handler === null) throw new Error('媒体协议处理器未注册')
        const url = signMediaUrl(secret, { kind: 'thumb', albumId: 1, seq: 11, size: 256 })
        const controller = new AbortController()
        const pending = handler(new Request(url, { signal: controller.signal }))
        await new Promise((resolve) => setTimeout(resolve, 0))
        controller.abort()
        const cancelled = await pending
        expect(cancelled.status).toBe(404)
        expect(calls).toBe(1)
        expect(cancelId).toBe(lastId)

        const retried = await handler(new Request(url))
        expect(retried.status).toBe(200)
        expect(await retried.text()).toBe('after-cancel-11')
        expect(calls).toBe(2)
    })
})
