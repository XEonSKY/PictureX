/**
 * Pixiv 作者/标签资料：本地聚合、24 小时新鲜度与关注状态写入。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import type {
    PixivIllustDetail,
    PixivIllustSearchPage,
    PixivUserDetail,
} from '../../../../src/main/domain/pixiv/client.ts'
import {
    createPixivImageCache,
    pixivImageCacheKey,
} from '../../../../src/main/domain/pixiv/image-cache.ts'
import {
    readAuthorDetail,
    readTagDetail,
    refreshAuthorProfile,
    refreshTagProfile,
    setFollow,
} from '../../../../src/main/domain/pixiv/profile.ts'

/** 测试相册 ID。 */
const albumId = '0123456789ab'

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
 * 创建临时数据库与一个相册。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-profile-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    db.prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)').run(
        albumId,
        join(dataDir, 'album'),
        '资料相册',
        1,
    )
    return db
}

/**
 * 插入一件作品。
 *
 * @param db 应用数据库
 * @param work 作品字段
 * @returns 无
 */
function insertWork(
    db: AppDatabase,
    work: {
        id: string
        userName?: string
        userId?: string
        pageCount?: number
        tags?: string[]
        fetchedAt?: number
    },
): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, 0, ?, 'ok', ?)`,
    ).run(
        work.id,
        `作品 ${work.id}`,
        work.userName ?? '画师 A',
        work.userId ?? '77',
        work.pageCount ?? 1,
        `https://img/${work.id}_sq.jpg`,
        JSON.stringify(work.tags ?? ['風景']),
        JSON.stringify(
            Array.from(
                { length: work.pageCount ?? 1 },
                (_item, index) => `https://img/${work.id}_p${String(index)}.jpg`,
            ),
        ),
        work.fetchedAt ?? 1000,
        work.fetchedAt ?? 1000,
    )
}

/**
 * 插入一个资产。
 *
 * @param db 应用数据库
 * @param seq 资产序号
 * @param filename 文件名
 * @returns 无
 */
function insertAsset(db: AppDatabase, seq: number, filename: string): void {
    const hex = seq.toString(16).padStart(8, '0')
    db.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', ?)`,
    ).run(
        albumId,
        seq,
        hex,
        '00000001',
        `00000001-${albumId}-${hex}`,
        `media/${filename}`,
        filename,
        seq,
    )
}

/**
 * 构造一张 1×1 的 PNG 字节，供图片缓存落盘使用。
 *
 * @returns PNG 字节
 */
function pngBytes(): Buffer {
    return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
    )
}

/**
 * 创建会返回 PNG 的图片缓存，落盘到当前临时目录。
 *
 * @returns 图片缓存
 */
function createCoverCache() {
    return createPixivImageCache({
        dataDir: dataDir as string,
        fetchImpl: (async () =>
            new Response(new Uint8Array(pngBytes()), {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })) as typeof fetch,
    })
}

/**
 * 构造一张插画，只填推荐图相关字段。
 *
 * @param thumbUrl 方形缩略图
 * @returns 插画详情
 */
function makeSearchIllust(thumbUrl: string | null): PixivIllustDetail {
    return {
        id: '9001',
        title: '推荐图',
        userName: '画师',
        userId: '7',
        authorAvatarUrl: null,
        pageCount: 1,
        urls: [],
        thumbUrl,
        tags: [],
        translatedTags: [],
        isUgoira: false,
    }
}

/**
 * 把资产登记为作品的一页。
 *
 * @param db 应用数据库
 * @param seq 资产序号
 * @param illustId 作品 ID
 * @param pageIndex 页序号
 * @returns 无
 */
function linkPage(db: AppDatabase, seq: number, illustId: string, pageIndex: number): void {
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
    ).run(albumId, seq, illustId, pageIndex)
}

describe('Pixiv 作者资料', () => {
    it('作者详情聚合本地作品、页数与资产封面', () => {
        const db = createFixture()
        insertWork(db, { id: '801', pageCount: 3, fetchedAt: 1000 })
        insertWork(db, { id: '802', pageCount: 2, fetchedAt: 2000 })
        insertAsset(db, 1, '801_p0.jpg')
        insertAsset(db, 2, '801_p1.jpg')
        linkPage(db, 1, '801', 0)
        linkPage(db, 2, '801', 1)

        const detail = readAuthorDetail(db, '77', {
            thumbUrl: (album, seq) => `thumb:${album}:${String(seq)}`,
        })
        expect(detail).toMatchObject({
            userId: '77',
            userName: '画师 A',
            works: 2,
            localPages: 2,
            assetCount: 2,
            complete: false,
            following: false,
        })
        expect(detail.coverThumbUrl).toBe(`thumb:${albumId}:1`)

        const empty = readAuthorDetail(db, '999')
        expect(empty).toMatchObject({ works: 0, localPages: 0, complete: false })
        expect(empty.coverThumbUrl).toBeNull()
    })

    it('仅本地作者键聚合本地作品并输出 online=false', () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
             ) VALUES (?, ?, ?, NULL, ?, ?, '["風景"]', '[]', ?, 0, ?, 'ok', ?)`,
        ).run(
            '851',
            '离线作品',
            '离线画师',
            2,
            'https://img/851_sq.jpg',
            '["https://img/851_p0.jpg", "https://img/851_p1.jpg"]',
            1000,
            1000,
        )
        insertAsset(db, 1, '851_p0.jpg')
        linkPage(db, 1, '851', 0)

        const detail = readAuthorDetail(db, 'name:离线画师', {
            thumbUrl: () => 'thumb:local',
        })
        expect(detail).toMatchObject({
            userId: 'name:离线画师',
            online: false,
            userName: '离线画师',
            works: 1,
            localPages: 1,
            assetCount: 1,
            coverThumbUrl: 'thumb:local',
            following: false,
            complete: false,
        })
        // 数字作者键仍然是在线作者。
        expect(readAuthorDetail(db, '77').online).toBe(true)
    })

    it('仅本地作者键拒绝在线资料补全与关注', async () => {
        const db = createFixture()
        insertWork(db, { id: '861' })
        let calls = 0
        const client = {
            async userDetail(): Promise<PixivUserDetail> {
                calls += 1
                throw new Error('不应调用作者资料')
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                calls += 1
                throw new Error('不应调用搜索')
            },
        }

        await expect(
            refreshAuthorProfile({
                database: db,
                userId: 'name:画师 A',
                client: client as never,
                now: () => 0,
            }),
        ).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: '该作者缺少 Pixiv 作者 ID，只能查看本地作品',
        })
        await expect(
            setFollow({
                database: db,
                userId: 'name:画师 A',
                following: true,
                client: client as never,
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        expect(calls).toBe(0)
    })

    it('24 小时内复用本地资料，refresh=true 才重新抓取', async () => {
        const db = createFixture()
        insertWork(db, { id: '811' })
        let calls = 0
        const client = {
            async userDetail(userId: string): Promise<PixivUserDetail> {
                calls += 1
                return {
                    userId,
                    userName: '上游画师',
                    account: 'handle',
                    comment: '你好',
                    avatarUrl: 'https://img/avatar.jpg',
                    following: true,
                    totalWorks: 42,
                } as never
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                throw new Error('不应调用搜索')
            },
        }

        const first = await refreshAuthorProfile({
            database: db,
            userId: '77',
            client: client as never,
            now: () => 1_000_000,
        })
        expect(calls).toBe(1)
        expect(first).toMatchObject({
            userName: '上游画师',
            account: 'handle',
            comment: '你好',
            avatarUrl: 'https://img/avatar.jpg',
            following: true,
            totalWorks: 42,
            complete: true,
            works: 1,
        })

        // 1 小时后：未要求 refresh，直接用本地结果。
        await refreshAuthorProfile({
            database: db,
            userId: '77',
            client: client as never,
            now: () => 1_000_000 + 3_600_000,
        })
        expect(calls).toBe(1)

        // 强制刷新：必须再打一次上游。
        await refreshAuthorProfile({
            database: db,
            userId: '77',
            client: client as never,
            refresh: true,
            now: () => 1_000_000 + 3_600_000,
        })
        expect(calls).toBe(2)
    })

    it('作者已删除或不可见时写 missing 标记，重试窗口内即使强制刷新也不再请求上游', async () => {
        const db = createFixture()
        insertWork(db, { id: '815', userId: '88', userName: '已注销作者' })
        let calls = 0
        const missingClient = {
            async userDetail(): Promise<PixivUserDetail> {
                calls += 1
                throw new AppError('NOT_FOUND', 'Pixiv 请求的内容不存在或已删除')
            },
        }
        const start = 1_700_000_000_000
        const first = await refreshAuthorProfile({
            database: db,
            userId: '88',
            client: missingClient as never,
            refresh: true,
            now: () => start,
        })
        expect(calls).toBe(1)
        // 资料表写入 missing 标记与时间戳，聚合昵称仍可展示，complete 变为 true 后前端不再自动补全。
        expect(first).toMatchObject({
            userId: '88',
            userName: '已注销作者',
            complete: true,
            fetchedAt: start,
        })
        const row = db
            .prepare('SELECT status, fetched_at FROM pixiv_authors WHERE user_id = ?')
            .get('88') as { status: string; fetched_at: number }
        expect(row).toEqual({ status: 'missing', fetched_at: 1_700_000_000 })

        // 次日再次强制刷新：仍在 7 天重试窗口内，不发上游请求。
        const second = await refreshAuthorProfile({
            database: db,
            userId: '88',
            client: missingClient as never,
            refresh: true,
            now: () => start + 24 * 60 * 60 * 1000,
        })
        expect(calls).toBe(1)
        expect(second.complete).toBe(true)

        // 窗口过后允许重试一次；上游恢复后状态回到 ok。
        const recoveredClient = {
            async userDetail(userId: string): Promise<PixivUserDetail> {
                calls += 1
                return {
                    userId,
                    userName: '恢复作者',
                    account: 'back',
                    comment: '',
                    avatarUrl: null,
                    coverUrl: null,
                    following: false,
                    totalWorks: 1,
                    followingCount: null,
                    followerCount: null,
                } as never
            },
        }
        const recovered = await refreshAuthorProfile({
            database: db,
            userId: '88',
            client: recoveredClient as never,
            refresh: true,
            now: () => start + 8 * 24 * 60 * 60 * 1000,
        })
        expect(calls).toBe(2)
        expect(recovered).toMatchObject({ userName: '恢复作者', account: 'back' })
        expect(
            (
                db.prepare('SELECT status FROM pixiv_authors WHERE user_id = ?').get('88') as {
                    status: string
                }
            ).status,
        ).toBe('ok')
    })

    it('上游没给关注状态时补全不覆盖本地关注记录', async () => {
        const db = createFixture()
        insertWork(db, { id: '812' })
        // 用户刚点过关注：本地记录为 true，但上游详情没回 is_followed。
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, following, fetched_at)
             VALUES ('77', '本地画师', 1, 1000)`,
        ).run()
        const client = {
            async userDetail(userId: string): Promise<PixivUserDetail> {
                return {
                    userId,
                    userName: '上游画师',
                    account: 'handle',
                    comment: '',
                    avatarUrl: null,
                    following: null,
                    totalWorks: 1,
                } as never
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                throw new Error('不应调用搜索')
            },
        }

        const detail = await refreshAuthorProfile({
            database: db,
            userId: '77',
            client: client as never,
            refresh: true,
            now: () => 2_000_000,
        })
        expect(detail.following).toBe(true)
    })

    it('补全保留作品同步写下的封面，并把封面落盘回填 cover_local_key', async () => {
        const db = createFixture()
        insertWork(db, { id: '813' })
        // 作品同步先写入作者摘要与封面地址（未落盘）。
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, fetched_at, cover_url)
             VALUES ('77', '画师 A', 'https://img/avatar-77.jpg', 0, ?)`,
        ).run('https://i.pximg.net/cover-77.jpg')
        const cache = createCoverCache()
        const client = {
            async userDetail(userId: string): Promise<PixivUserDetail> {
                return {
                    userId,
                    userName: '上游画师',
                    account: 'handle',
                    comment: '',
                    avatarUrl: 'https://img/avatar.jpg',
                    following: false,
                    totalWorks: 3,
                } as never
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                throw new Error('不应调用搜索')
            },
        }

        const detail = await refreshAuthorProfile({
            database: db,
            userId: '77',
            client: client as never,
            cache,
            now: () => 2_000_000,
            view: { localUrl: (key) => `cache://${key}` },
        })

        const row = db
            .prepare(
                'SELECT cover_url, cover_local_key, cover_fetched_at FROM pixiv_authors WHERE user_id = ?',
            )
            .get('77') as { cover_url: string; cover_local_key: string; cover_fetched_at: number }
        expect(row.cover_url).toBe('https://i.pximg.net/cover-77.jpg')
        // 缓存键按 WHATWG 规范化后的地址计算，与落盘时同一个键。
        expect(row.cover_local_key).toBe(pixivImageCacheKey(new URL(row.cover_url).toString()))
        expect(row.cover_fetched_at).toBe(2_000_000)
        expect(detail.coverThumbUrl).toBe(`cache://${row.cover_local_key}`)
    })

    it('作者头像落 profile pack，并回填 avatarLocalUrl', async () => {
        const db = createFixture()
        insertWork(db, { id: '814' })
        const cache = createPixivImageCache({
            dataDir: dataDir as string,
            database: db,
            fetchImpl: (async () =>
                new Response(new Uint8Array(pngBytes()), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                })) as typeof fetch,
        })
        const client = {
            async userDetail(userId: string): Promise<PixivUserDetail> {
                return {
                    userId,
                    userName: '上游画师',
                    account: '',
                    comment: '',
                    avatarUrl: 'https://i.pximg.net/avatar-814.png',
                    following: false,
                    totalWorks: 1,
                } as never
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                throw new Error('不应调用搜索')
            },
        }
        const detail = await refreshAuthorProfile({
            database: db,
            userId: '77',
            client: client as never,
            cache,
            refresh: true,
            now: () => 3_000_000,
            view: { avatarUrl: (key) => `cache://${key}` },
        })
        const key = pixivImageCacheKey('https://i.pximg.net/avatar-814.png')
        expect(detail.avatarLocalUrl).toBe(`cache://${key}`)
        expect(cache.probe('avatar', 'https://i.pximg.net/avatar-814.png')).toMatchObject({
            cacheKey: key,
            ext: 'webp',
            width: 128,
            height: 128,
        })
    })

    it('关注状态写入上游并落本地记录', async () => {
        const db = createFixture()
        insertWork(db, { id: '821' })
        const calls: Array<[string, boolean]> = []
        const client = {
            async followUser(userId: string, following: boolean) {
                calls.push([userId, following])
                return { following }
            },
        }

        const result = await setFollow({ database: db, userId: '77', following: true, client })
        expect(result).toEqual({ following: true })
        expect(calls).toEqual([['77', true]])
        expect(readAuthorDetail(db, '77').following).toBe(true)

        await setFollow({ database: db, userId: '77', following: false })
        expect(readAuthorDetail(db, '77').following).toBe(false)
    })
})

describe('Pixiv 标签资料', () => {
    it('补全标签详情图标与译名并写入补全时间，之后 24 小时内不再请求', async () => {
        const db = createFixture()
        insertWork(db, { id: '901', tags: ['風景'] })
        insertWork(db, { id: '902', tags: ['風景'] })
        insertAsset(db, 1, '901_p0.jpg')
        linkPage(db, 1, '901', 0)

        let searches = 0
        let tagDetails = 0
        const client = {
            async userDetail(): Promise<PixivUserDetail> {
                throw new Error('不应调用作者资料')
            },
            async tagDetail(word: string) {
                tagDetails += 1
                return {
                    tag: word,
                    abstract: '',
                    imageUrl: 'https://i.pximg.net/tag-icon.jpg',
                    illustId: '72114149',
                    yomigana: '',
                }
            },
            async searchIllust(options: { word: string }): Promise<PixivIllustSearchPage> {
                searches += 1
                return {
                    illusts: [],
                    nextOffset: null,
                    tagTranslations: [{ name: options.word, translatedName: '风景' }],
                }
            },
        }

        const refreshed = await refreshTagProfile({
            database: db,
            tag: '風景',
            client: client as never,
            now: () => 1_000_000,
        })
        expect(searches).toBe(1)
        expect(tagDetails).toBe(1)
        expect(refreshed).toMatchObject({
            tag: '風景',
            translatedName: '风景',
            coverLocalUrl: null,
            coverRemoteUrl: 'https://i.pximg.net/tag-icon.jpg',
            coverSource: 'remote',
            coverFetchedAt: 1_000_000_000,
            works: 2,
            localPages: 1,
            assetCount: 1,
            complete: true,
        })

        const cached = await refreshTagProfile({
            database: db,
            tag: '風景',
            client: client as never,
            now: () => 1_000_000 + 1000,
        })
        expect(searches).toBe(1)
        expect(tagDetails).toBe(1)
        expect(cached.translatedName).toBe('风景')

        // 未补全过的标签：译名为空串、complete 为 false。
        const unknown = readTagDetail(db, '未知')
        expect(unknown).toMatchObject({
            translatedName: '',
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
            works: 0,
            complete: false,
        })
    })

    it('补全标签详情图标：落盘到 cover 分区、写回 cover_local_key 并标记 pixpedia 来源', async () => {
        const db = createFixture()
        insertWork(db, { id: '911', tags: ['風景'] })
        const cache = createCoverCache()
        const client = {
            async userDetail(): Promise<PixivUserDetail> {
                throw new Error('不应调用作者资料')
            },
            async tagDetail(word: string) {
                return {
                    tag: word,
                    abstract: '标签简介',
                    imageUrl: 'https://i.pximg.net/tag-icon.jpg',
                    illustId: '72114149',
                    yomigana: '',
                }
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                return {
                    // 搜索结果只取译名，作品缩略图不再充当标签图标。
                    illusts: [makeSearchIllust('https://i.pximg.net/search-first.jpg')],
                    nextOffset: null,
                    tagTranslations: [{ name: '風景', translatedName: '风景' }],
                }
            },
        }

        await refreshTagProfile({
            database: db,
            tag: '風景',
            client: client as never,
            cache,
            now: () => 3_000_000,
        })

        const row = db
            .prepare(
                `SELECT translated_name, cover_url, cover_local_key, cover_fetched_at, cover_source
                 FROM pixiv_tags WHERE tag = ?`,
            )
            .get('風景') as {
            translated_name: string
            cover_url: string
            cover_local_key: string
            cover_fetched_at: number
            cover_source: string
        }
        expect(row.translated_name).toBe('风景')
        expect(row.cover_url).toBe('https://i.pximg.net/tag-icon.jpg')
        expect(row.cover_local_key).toBe(pixivImageCacheKey('https://i.pximg.net/tag-icon.jpg'))
        expect(row.cover_fetched_at).toBe(3_000_000)
        expect(row.cover_source).toBe('pixpedia')
    })

    it('落盘失败不影响标签详情图标地址的写入', async () => {
        const db = createFixture()
        insertWork(db, { id: '912', tags: ['風景'] })
        const cache = createPixivImageCache({
            dataDir: dataDir as string,
            fetchImpl: (async () =>
                new Response('boom', {
                    status: 500,
                    headers: { 'content-type': 'text/plain' },
                })) as typeof fetch,
        })
        const client = {
            async userDetail(): Promise<PixivUserDetail> {
                throw new Error('不应调用作者资料')
            },
            async tagDetail(word: string) {
                return {
                    tag: word,
                    abstract: '',
                    imageUrl: 'https://i.pximg.net/tag-icon.jpg',
                    illustId: '72114149',
                    yomigana: '',
                }
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                return {
                    illusts: [],
                    nextOffset: null,
                    tagTranslations: [],
                }
            },
        }

        await refreshTagProfile({
            database: db,
            tag: '風景',
            client: client as never,
            cache,
            now: () => 4_000_000,
        })
        const row = db
            .prepare(
                `SELECT cover_url, cover_local_key, cover_fetched_at, cover_source
                 FROM pixiv_tags WHERE tag = ?`,
            )
            .get('風景') as {
            cover_url: string
            cover_local_key: string | null
            cover_fetched_at: number
            cover_source: string
        }
        expect(row.cover_url).toBe('https://i.pximg.net/tag-icon.jpg')
        expect(row.cover_local_key).toBeNull()
        expect(row.cover_fetched_at).toBe(4_000_000)
        expect(row.cover_source).toBe('pixpedia')
    })

    it('标签详情没有图标时清掉旧来源封面；搜索失败保留旧译名', async () => {
        const db = createFixture()
        insertWork(db, { id: '913', tags: ['風景'] })
        db.prepare(
            `INSERT INTO pixiv_tags
                (tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
            '風景',
            '旧风景译名',
            1,
            'https://i.pximg.net/old-search.jpg',
            'oldkey',
            1_700_000_000,
        )
        const client = {
            async userDetail(): Promise<PixivUserDetail> {
                throw new Error('不应调用作者资料')
            },
            async tagDetail(word: string) {
                return {
                    tag: word,
                    abstract: '',
                    imageUrl: null,
                    illustId: null,
                    yomigana: '',
                }
            },
            async searchIllust(): Promise<PixivIllustSearchPage> {
                throw new Error('搜索失败不应阻断图标补全')
            },
        }

        const refreshed = await refreshTagProfile({
            database: db,
            tag: '風景',
            client: client as never,
            now: () => 5_000_000,
        })
        expect(refreshed).toMatchObject({
            translatedName: '旧风景译名',
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 5_000_000_000,
            complete: true,
        })
        const row = db
            .prepare(
                `SELECT translated_name, fetched_at, cover_url, cover_local_key, cover_source
                 FROM pixiv_tags WHERE tag = ?`,
            )
            .get('風景') as {
            translated_name: string
            fetched_at: number
            cover_url: string | null
            cover_local_key: string | null
            cover_source: string
        }
        expect(row).toEqual({
            translated_name: '旧风景译名',
            fetched_at: 5_000_000,
            cover_url: null,
            cover_local_key: null,
            cover_source: 'pixpedia',
        })
    })
})
