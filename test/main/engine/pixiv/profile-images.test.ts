/**
 * 资料图片批量补图：不再受 60/12 单次上限约束，并且只在 pack 里没有时才回源。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { createPixivImageCache } from '../../../../src/main/engine/pixiv/image-cache.ts'
import {
    clearProfilePack,
    profileImageDir,
} from '../../../../src/main/engine/pixiv/profile-pack.ts'
import { syncPixivProfileImages } from '../../../../src/main/engine/pixiv/profile-images.ts'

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
 * 创建临时数据库。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-profile-images-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    return db
}

describe('资料图片批量补图', () => {
    it('超过 60 个作者与 12 个标签时一次跑完，第二次全部命中', async () => {
        const db = createFixture()
        const dir = dataDir as string
        const authorCount = 130
        const tagCount = 13
        db.transaction(() => {
            for (let index = 0; index < authorCount; index += 1) {
                db.prepare(
                    `INSERT INTO pixiv_authors (user_id, user_name, avatar_url)
                     VALUES (?, ?, ?)`,
                ).run(
                    String(index),
                    `作者${String(index)}`,
                    `https://i.pximg.net/avatar/${String(index)}.png`,
                )
            }
            for (let index = 0; index < tagCount; index += 1) {
                db.prepare(
                    `INSERT INTO pixiv_tags (tag, translated_name, cover_url)
                     VALUES (?, '', ?)`,
                ).run(`标签${String(index)}`, `https://i.pximg.net/cover/${String(index)}.png`)
            }
        })

        const png = await sharp({
            create: {
                width: 80,
                height: 80,
                channels: 3,
                background: { r: 60, g: 90, b: 120 },
            },
        })
            .png()
            .toBuffer()
        let fetches = 0
        const cache = createPixivImageCache({
            dataDir: dir,
            database: db,
            fetchImpl: (async () => {
                fetches += 1
                return new Response(png, { headers: { 'content-type': 'image/png' } })
            }) as unknown as typeof fetch,
        })

        const first = await syncPixivProfileImages({ database: db, cache })
        expect(first.authors).toBe(authorCount)
        expect(first.tags).toBe(tagCount)
        expect(fetches).toBe(authorCount + tagCount)
        const stats = cache.stats()
        expect(stats.find((item) => item.partition === 'avatar')?.entries).toBe(authorCount)
        expect(stats.find((item) => item.partition === 'cover')?.entries).toBe(tagCount)

        const second = await syncPixivProfileImages({ database: db, cache })
        expect(second).toEqual({ authors: 0, tags: 0 })
        expect(fetches).toBe(authorCount + tagCount)
    }, 30_000)

    it('索引行还在但 pack 条目已丢失时，重新回源落盘', async () => {
        const db = createFixture()
        const dir = dataDir as string
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url)
             VALUES (?, ?, ?)`,
        ).run('1', '作者', 'https://i.pximg.net/avatar/1.png')

        const png = await sharp({
            create: {
                width: 64,
                height: 64,
                channels: 3,
                background: { r: 10, g: 20, b: 30 },
            },
        })
            .png()
            .toBuffer()
        let fetches = 0
        const cache = createPixivImageCache({
            dataDir: dir,
            database: db,
            fetchImpl: (async () => {
                fetches += 1
                return new Response(png, { headers: { 'content-type': 'image/png' } })
            }) as unknown as typeof fetch,
        })

        expect((await syncPixivProfileImages({ database: db, cache })).authors).toBe(1)
        expect(fetches).toBe(1)
        // 模拟 pack 被重建或配额清空：缓存行仍在，字节已经没了。
        clearProfilePack(profileImageDir(dir), 'avatar')
        const rows = db.prepare('SELECT COUNT(*) AS count FROM pixiv_image_cache').get() as {
            count: number
        }
        expect(rows.count).toBe(1)

        const repaired = await syncPixivProfileImages({ database: db, cache })
        expect(repaired.authors).toBe(1)
        expect(fetches).toBe(2)
        expect(cache.stats().find((item) => item.partition === 'avatar')?.entries).toBe(1)
    }, 30_000)
})
