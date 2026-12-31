import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { signCacheUrl, verifyCacheUrl } from '../../../src/renderer/contracts/signing'
import { parseProfileCacheKey, putProfileImage } from '../../../src/main/domain/pixiv/profile-pack'
import { closeAllPixivCacheDatabases } from '../../../src/main/domain/pixiv/cache-db'
import { invalidateFdPool } from '../../../src/main/data/io/fd-pool'
import { resolveCachedImage, resolveCachedImageByKey } from '../../../src/main/protocols/cache'

const secret = 'test-secret'

/** 临时数据目录；用例结束后清理。 */
let dataDir: string | undefined

afterEach(async () => {
    closeAllPixivCacheDatabases()
    if (dataDir) {
        await rm(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 建一个带缓存分区的临时数据目录。
 *
 * @returns 数据目录绝对路径
 */
async function makeDataDir(): Promise<string> {
    // 先展开真实路径：Windows runner 的 tmpdir 可能是 8.3 短名（RUNNER~1），
    // 统一用真实路径与实现里的 async realpath 对齐，避免 sync/async 展开差异。
    dataDir = await realpath(await mkdtemp(join(tmpdir(), 'picturex-cache-')))
    return dataDir
}

describe('pxcache 资料图片 pack 键', () => {
    it('签名后能校验并拆出头像/封面种类与缓存键', () => {
        const key = 'profile/avatar/0123456789abcdef0123456789abcdef'
        const url = signCacheUrl(secret, key, 60_000)
        const verified = verifyCacheUrl(secret, url)
        expect(verified).toBe(key)
        expect(parseProfileCacheKey(verified as string)).toEqual({
            kind: 'avatar',
            cacheKey: '0123456789abcdef0123456789abcdef',
        })
    })

    it('封面路径同样被允许', () => {
        const key = 'profile/cover/abcdef'
        expect(verifyCacheUrl(secret, signCacheUrl(secret, key))).toBe(key)
    })

    it('拒绝未列入白名单的 profile 子目录与更深路径', () => {
        expect(parseProfileCacheKey('profile/other/abcdef')).toBeNull()
        expect(parseProfileCacheKey('profile/avatar/a/b')).toBeNull()
        expect(() => signCacheUrl(secret, 'profile/other/abcdef')).toThrow()
        expect(() => signCacheUrl(secret, 'profile/avatar/a/b')).toThrow()
    })

    it('缩略图 pack 键也被识别，普通单文件保持原语义', () => {
        expect(parseProfileCacheKey('profile/thumb/k1')).toEqual({
            kind: 'thumb',
            cacheKey: 'k1',
        })
        expect(parseProfileCacheKey('profile/thumb/')).toBeNull()
        expect(parseProfileCacheKey('abc.jpg')).toBeNull()
    })
})

describe('pxcache 图片解析（剪贴板复制用）', () => {
    it('单文件缓存（未分区）返回真实路径', async () => {
        const root = await makeDataDir()
        const dir = join(root, 'cache', 'remote')
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'b.png'), 'png')

        const resolved = await resolveCachedImage(root, secret, signCacheUrl(secret, 'b.png'))
        expect(resolved).toEqual({ path: await realpath(join(dir, 'b.png')) })
    })

    it('pack 分区返回解码后的字节', async () => {
        const root = await makeDataDir()
        const profileDir = root
        const data = Buffer.from('webp-bytes')
        await putProfileImage({ profileDir, kind: 'thumb', key: 'k1', data, width: 8, height: 8 })

        const resolved = await resolveCachedImage(
            root,
            secret,
            signCacheUrl(secret, 'profile/thumb/k1'),
        )
        expect(resolved?.path).toBeUndefined()
        expect(Buffer.from(resolved?.bytes ?? [])).toEqual(data)
    })

    it('文件不存在或签名非法时返回 null', async () => {
        const root = await makeDataDir()
        expect(await resolveCachedImage(root, secret, signCacheUrl(secret, 'miss.jpg'))).toBeNull()
        expect(await resolveCachedImage(root, secret, 'pxcache://file/thumb/a.jpg')).toBeNull()
        expect(
            await resolveCachedImage(root, secret, signCacheUrl('other-secret', 'thumb/a.jpg')),
        ).toBeNull()
        expect(await resolveCachedImage(root, secret, 'https://example.com/a.jpg')).toBeNull()
    })

    it('资料 pack 缺失时返回 null 而不是抛错', async () => {
        const root = await makeDataDir()
        const url = signCacheUrl(secret, 'profile/avatar/0123456789abcdef')
        expect(await resolveCachedImage(root, secret, url)).toBeNull()
    })
})

describe('pxcache 资料 pack 协议直读（条件请求与内容版本）', () => {
    it('首次读取返回字节与内容版本 ETag，再带 ETag 请求直接 304', async () => {
        const root = await makeDataDir()
        const data = Buffer.from('RIFF0000WEBPdata')
        await putProfileImage({
            profileDir: root,
            kind: 'avatar',
            key: 'k1',
            data,
            width: 8,
            height: 8,
        })

        const first = await resolveCachedImageByKey(root, 'profile/avatar/k1', null)
        expect(first?.status).toBe('ok')
        if (!first || first.status !== 'ok') return
        expect(first.source.bytes?.equals(data)).toBe(true)
        expect(first.mime).toBe('image/webp')
        expect(first.etag).toMatch(/^"[0-9a-f]+-\d+"$/)

        const second = await resolveCachedImageByKey(root, 'profile/avatar/k1', first.etag ?? null)
        expect(second).toEqual({
            status: 'not-modified',
            etag: first.etag,
            mime: 'image/webp',
        })
    })

    it('同键写入新内容后版本变化，旧 ETag 返回新字节', async () => {
        const root = await makeDataDir()
        await putProfileImage({
            profileDir: root,
            kind: 'cover',
            key: 'k1',
            data: Buffer.from('old-cover'),
            width: 8,
            height: 8,
        })
        const first = await resolveCachedImageByKey(root, 'profile/cover/k1', null)
        if (!first || first.status !== 'ok') throw new Error('首次读取失败')
        await putProfileImage({
            profileDir: root,
            kind: 'cover',
            key: 'k1',
            data: Buffer.from('new-cover-bytes'),
            width: 8,
            height: 8,
        })
        const next = await resolveCachedImageByKey(root, 'profile/cover/k1', first.etag ?? null)
        expect(next?.status).toBe('ok')
        if (!next || next.status !== 'ok') return
        expect(next.source.bytes?.toString()).toBe('new-cover-bytes')
        expect(next.etag).not.toBe(first.etag)
    })

    it('索引命中后内存缓存生效，pack 字节不可读时自愈删除索引行', async () => {
        const root = await makeDataDir()
        await putProfileImage({
            profileDir: root,
            kind: 'thumb',
            key: 'k1',
            data: Buffer.from('thumb-bytes'),
            width: 8,
            height: 8,
        })
        const ok = await resolveCachedImageByKey(root, 'profile/thumb/k1', null)
        expect(ok?.status).toBe('ok')
        // 外部删除 pack：读取失败后清掉索引行，下一次请求按未命中返回 null。
        await invalidateFdPool()
        await rm(join(root, 'cache', 'pixiv', 'pixiv.medium.pack'), { force: true })
        expect(await resolveCachedImageByKey(root, 'profile/thumb/k1', null)).toBeNull()
        expect(await resolveCachedImageByKey(root, 'profile/thumb/k1', null)).toBeNull()
    })

    it('非法或越界缓存键不命中任何 pack', async () => {
        const root = await makeDataDir()
        expect(await resolveCachedImageByKey(root, 'profile/avatar/../secret', null)).toBeNull()
        expect(await resolveCachedImageByKey(root, 'profile/other/k1', null)).toBeNull()
    })
})
