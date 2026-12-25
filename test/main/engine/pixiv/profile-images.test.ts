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
} from '../../../helpers/pixiv-test-db'
import { createPixivImageCache } from '../../../../src/main/domain/pixiv/image-cache.ts'
import {
    clearProfilePack,
    profileImageDir,
} from '../../../../src/main/domain/pixiv/profile-pack.ts'
import {
    refreshMissingPixivTagCovers,
    syncPixivProfileImages,
} from '../../../../src/main/domain/pixiv/profile-images.ts'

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
                    `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_source)
                     VALUES (?, '', ?, 'pixpedia')`,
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
        const stats = await cache.stats()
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
        expect((await cache.stats()).find((item) => item.partition === 'avatar')?.entries).toBe(1)
    }, 30_000)

    it('按需补标签图标：只挑选没有 pixpedia 图标的高频标签，走标签详情接口', async () => {
        const db = createFixture()
        const insertWork = db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at, tags_json)
             VALUES (?, '', '', 1, 1, ?)`,
        )
        insertWork.run('1', '["旧来源"]')
        insertWork.run('2', '["缺图标"]')
        insertWork.run('3', '["已补"]')
        // 旧版搜索首图：cover_source 为空，不算有效图标，必须重新补。
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_source)
             VALUES (?, '', ?, '')`,
        ).run('旧来源', 'https://i.pximg.net/old-search.jpg')
        // 已经用标签详情接口补过：不再进入候选。
        db.prepare(
            `INSERT INTO pixiv_tags (tag, cover_url, cover_fetched_at, cover_source)
             VALUES (?, ?, 100, 'pixpedia')`,
        ).run('已补', 'https://i.pximg.net/icon-3.jpg')

        const requested: string[] = []
        const completed = await refreshMissingPixivTagCovers({
            database: db,
            cache: {
                ensure: async (options: { url: string }) => ({
                    cacheKey: `key:${options.url}`,
                    hit: false,
                }),
            } as never,
            client: {
                tagDetail: async (word: string) => {
                    requested.push(word)
                    return {
                        tag: word,
                        abstract: '',
                        imageUrl: `https://i.pximg.net/icon-${word}.jpg`,
                        illustId: '1',
                        yomigana: '',
                    }
                },
                searchIllust: async () => ({
                    illusts: [],
                    nextOffset: null,
                    tagTranslations: [],
                }),
            } as never,
        })

        expect(completed).toBe(2)
        expect(requested.sort()).toEqual(['旧来源', '缺图标'])
        const rows = db
            .prepare(
                'SELECT tag, cover_url, cover_local_key, cover_source FROM pixiv_tags ORDER BY tag',
            )
            .all() as unknown as {
            tag: string
            cover_url: string
            cover_local_key: string
            cover_source: string
        }[]
        expect(rows).toEqual(
            expect.arrayContaining([
                {
                    tag: '旧来源',
                    cover_url: 'https://i.pximg.net/icon-旧来源.jpg',
                    cover_local_key: 'key:https://i.pximg.net/icon-旧来源.jpg',
                    cover_source: 'pixpedia',
                },
                {
                    tag: '缺图标',
                    cover_url: 'https://i.pximg.net/icon-缺图标.jpg',
                    cover_local_key: 'key:https://i.pximg.net/icon-缺图标.jpg',
                    cover_source: 'pixpedia',
                },
                {
                    tag: '已补',
                    cover_url: 'https://i.pximg.net/icon-3.jpg',
                    cover_local_key: null,
                    cover_source: 'pixpedia',
                },
            ]),
        )
    })
})

describe('资料图片本地优先与离线降级', () => {
    it('本地已有 pixpedia 图标时不请求标签详情', async () => {
        const db = createFixture()
        const now = Math.floor(Date.now() / 1000)
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at, tags_json)
             VALUES ('1', '', '', 1, 1, '["本地标签"]')`,
        ).run()
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, fetched_at, cover_url, cover_fetched_at, cover_source)
             VALUES ('本地标签', '本地译名', ?, 'https://i.pximg.net/local.png', ?, 'pixpedia')`,
        ).run(now, now)
        let clientCalls = 0

        const completed = await refreshMissingPixivTagCovers({
            database: db,
            cache: { ensure: async () => ({ cacheKey: 'k', hit: true }) } as never,
            client: {
                tagDetail: async () => {
                    clientCalls += 1
                    throw new Error('本地资料新鲜时不应请求标签详情')
                },
                searchIllust: async () => {
                    clientCalls += 1
                    throw new Error('本地资料新鲜时不应请求标签搜索')
                },
            } as never,
        })

        expect(clientCalls).toBe(0)
        expect(completed).toBe(0)
    })

    it('标签补全失败时保留本地资料且不抛出', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at, tags_json)
             VALUES ('1', '', '', 1, 1, '["旧标签"]')`,
        ).run()
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_source)
             VALUES ('旧标签', '旧译名', 'https://i.pximg.net/old.png', '')`,
        ).run()

        const completed = await refreshMissingPixivTagCovers({
            database: db,
            cache: { ensure: async () => ({ cacheKey: 'k', hit: true }) } as never,
            client: {
                tagDetail: async () => {
                    throw new Error('上游不可用')
                },
                searchIllust: async () => {
                    throw new Error('上游不可用')
                },
            } as never,
        })

        expect(completed).toBe(0)
        const row = db
            .prepare(
                'SELECT translated_name, cover_url, cover_source FROM pixiv_tags WHERE tag = ?',
            )
            .get('旧标签')
        expect(row).toEqual({
            translated_name: '旧译名',
            cover_url: 'https://i.pximg.net/old.png',
            cover_source: '',
        })
    })
})
