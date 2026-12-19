import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { verifyCacheUrl } from '../../../../src/renderer/contracts/signing'
import { openPixivDatabase, type AppDatabase } from '../../../helpers/pixiv-test-db.ts'
import { createCachedImageUrlSigner } from '../../../../src/main/engine/pixiv/cache-urls.ts'
import {
    encodeProfileImage,
    profileImageDir,
    putProfileImage,
} from '../../../../src/main/engine/pixiv/profile-pack.ts'
import { pixivCacheDir } from '../../../../src/main/engine/pixiv/paths.ts'

const secret = 'cache-urls-test-secret'
let dataDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 建一个带 Pixiv 表的临时库。
 *
 * @returns 数据目录
 */
function createFixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-cache-urls-'))
    dataDir = dir
    database = openPixivDatabase(join(dir, 'app.db'))
    return dir
}

/**
 * 往 pack 里写一张真实头像。
 *
 * @param dir 数据目录
 * @returns 缓存键
 */
async function putAvatar(dir: string): Promise<string> {
    const encoded = await encodeProfileImage(
        'avatar',
        await sharp({
            create: { width: 64, height: 64, channels: 3, background: { r: 1, g: 2, b: 3 } },
        })
            .png()
            .toBuffer(),
    )
    await putProfileImage({
        profileDir: profileImageDir(dir),
        kind: 'avatar',
        key: 'avatar-key',
        data: encoded.data,
        width: encoded.width,
        height: encoded.height,
    })
    return 'avatar-key'
}

describe('头像/封面缓存地址签名', () => {
    it('pack 里有条目时签成 profile/<分区>/<键>', async () => {
        const dir = createFixture()
        const key = await putAvatar(dir)
        const sign = createCachedImageUrlSigner({
            database: database as AppDatabase,
            dataDir: dir,
            secret,
        })
        const url = sign('avatar', key)
        expect(url).not.toBeNull()
        expect(verifyCacheUrl(secret, url as string)).toBe(`profile/avatar/${key}`)
    })

    it('索引行还在但 pack 条目丢失时返回 null 并清掉失效行', async () => {
        const dir = createFixture()
        const db = database as AppDatabase
        db.prepare(
            `INSERT INTO pixiv_image_cache
                (cache_key, url, partition, ext, bytes, fetched_at, last_access, source)
             VALUES (?, ?, 'avatar', 'webp', 10, ?, ?, 'profile')`,
        ).run('gone', 'https://i.pximg.net/avatar/gone.png', Date.now(), Date.now())
        const sign = createCachedImageUrlSigner({ database: db, dataDir: dir, secret })

        expect(sign('avatar', 'gone')).toBeNull()
        const rows = db.prepare('SELECT COUNT(*) AS count FROM pixiv_image_cache').get() as {
            count: number
        }
        expect(rows.count).toBe(0)
    })

    it('旧版单文件存在时签名，缺失时返回 null', async () => {
        const dir = createFixture()
        const db = database as AppDatabase
        const coverDir = join(pixivCacheDir(dir), 'cover')
        mkdirSync(coverDir, { recursive: true })
        const sign = createCachedImageUrlSigner({ database: db, dataDir: dir, secret })

        expect(sign('cover', 'legacy.webp')).toBeNull()
        writeFileSync(join(coverDir, 'legacy.webp'), Buffer.from('bytes'))
        const url = sign('cover', 'legacy.webp')
        expect(url).not.toBeNull()
        expect(verifyCacheUrl(secret, url as string)).toBe('cover/legacy.webp')
    })
})
