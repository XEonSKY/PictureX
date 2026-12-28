import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { signCacheUrl } from '../../../src/renderer/contracts/signing'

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

const { registerCacheProtocol } = await import('../../../src/main/protocols/cache.ts')
const { putProfileImage } = await import('../../../src/main/domain/pixiv/profile-pack.ts')
const { closeAllPixivCacheDatabases } = await import('../../../src/main/domain/pixiv/cache-db.ts')

const secret = 'test-secret'
let dataDir: string | undefined

afterEach(async () => {
    closeAllPixivCacheDatabases()
    if (dataDir) {
        await rm(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 注册协议并建临时数据目录。
 *
 * @returns 数据目录与处理器
 */
async function setup(): Promise<{ root: string; handle: (request: Request) => Promise<Response> }> {
    dataDir = await realpath(await mkdtemp(join(tmpdir(), 'picturex-cache-protocol-')))
    registerCacheProtocol(secret, () => dataDir as string)
    if (!captured.handler) {
        throw new Error('pxcache 协议处理器未注册')
    }
    return { root: dataDir, handle: captured.handler }
}

describe('pxcache 协议处理器直读资料 pack', () => {
    it('验签失败返回 403，未缓存返回 404 且不可缓存', async () => {
        const { handle } = await setup()
        const forbidden = await handle(new Request('pxcache://profile/avatar/k1'))
        expect(forbidden.status).toBe(403)

        const missing = await handle(new Request(signCacheUrl(secret, 'profile/avatar/missing')))
        expect(missing.status).toBe(404)
        expect(missing.headers.get('cache-control')).toBe('no-store')
    })

    it('命中返回字节、ETag 与私有缓存头；带 If-None-Match 返回 304', async () => {
        const { root, handle } = await setup()
        const data = Buffer.from('RIFF0000WEBP-data')
        await putProfileImage({
            profileDir: root,
            kind: 'avatar',
            key: 'k1',
            data,
            width: 8,
            height: 8,
        })
        const url = signCacheUrl(secret, 'profile/avatar/k1')

        const first = await handle(new Request(url))
        expect(first.status).toBe(200)
        expect(Buffer.from(await first.arrayBuffer()).equals(data)).toBe(true)
        expect(first.headers.get('content-type')).toBe('image/webp')
        expect(first.headers.get('cache-control')).toBe('private, max-age=86400')
        const etag = first.headers.get('etag')
        expect(etag).toMatch(/^"[0-9a-f]+-\d+"$/)

        const second = await handle(new Request(url, { headers: { 'if-none-match': etag ?? '' } }))
        expect(second.status).toBe(304)
        expect(second.headers.get('etag')).toBe(etag)
        expect(await second.text()).toBe('')
    })
})
