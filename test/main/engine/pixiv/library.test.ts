import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { PixivClient, type PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { listPixivIllusts, syncPixivLibrary } from '../../../../src/main/domain/pixiv/library.ts'
import { toUnixSeconds } from '../../../../src/main/data/util/time.ts'

let dataDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建响应。
 *
 * @param body 响应体
 * @returns 响应
 */
function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    })
}

/**
 * 构造插画详情。
 *
 * @param id 插画 ID
 * @param title 标题
 * @returns 插画详情
 */
function makeIllust(id: string, title: string): PixivIllustDetail {
    return {
        id,
        title,
        userName: '画师',
        userId: null,
        authorAvatarUrl: null,
        pageCount: 2,
        urls: [`https://img/${id}_p0.jpg`, `https://img/${id}_p1.jpg`],
        thumbUrl: `https://img/${id}_square.jpg`,
        tags: [`标签${id}`],
        translatedTags: [],
        isUgoira: false,
    }
}

/**
 * 插入一条「已完整」的作品缓存。
 *
 * @param db 应用数据库
 * @param id 插画 ID
 * @param fetchedAt 抓取时间戳
 * @param userId 作者 ID；传 null 模拟缺作者 ID 的旧数据
 * @returns 无
 */
function insertCachedIllust(
    db: AppDatabase,
    id: string,
    fetchedAt: number,
    userId: string | null = '7',
): void {
    // fetched_at 以 Unix 秒存储，与 upsertPixivWork 保持一致。
    const storedAt = toUnixSeconds(fetchedAt)
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, '[]', ?, 0, ?, 'ok', ?)`,
    ).run(
        id,
        `缓存标题 ${id}`,
        '画师',
        userId,
        `https://img/${id}_square.jpg`,
        JSON.stringify([`标签${id}`]),
        JSON.stringify([`https://img/${id}_p0.jpg`]),
        storedAt,
        storedAt,
    )
}

/**
 * 读取作品标题。
 *
 * @param db 应用数据库
 * @param id 插画 ID
 * @returns 标题；作品不存在时为 null
 */
function readTitle(db: AppDatabase, id: string): string | null {
    const row = db.prepare('SELECT title FROM pixiv_illusts WHERE id = ?').get(id) as
        { title: string } | undefined
    return row?.title ?? null
}

/**
 * 写入资料库翻页进度，模拟「之前已经同步过某一轮」。
 *
 * @param db 应用数据库
 * @param checkpoint 进度
 * @returns 无
 */
function seedLibraryCheckpoint(
    db: AppDatabase,
    scope: 'public' | 'private',
    checkpoint: { depth: number; complete: boolean },
): void {
    db.prepare(
        `INSERT INTO pixiv_library_checkpoint (kind, depth, complete, updated_at)
         VALUES (?, ?, ?, ?)`,
    ).run(`library:${scope}`, checkpoint.depth, checkpoint.complete ? 1 : 0, Date.now())
}

/**
 * 创建临时数据目录与应用数据库，并写入可用的 Pixiv 凭据。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-library-'))
    database = openAppDatabase(join(dataDir, 'app.db'))
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return database
}

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('Pixiv 收藏接口', () => {
    it('解析收藏列表并依据 next_url 计算下一页偏移', async () => {
        let requestedUrl = ''
        let requestedHeaders: Record<string, string> = {}
        const client = new PixivClient({
            accessToken: 'token',
            userId: '42',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
                requestedUrl = String(input)
                requestedHeaders = (init?.headers ?? {}) as Record<string, string>
                return jsonResponse({
                    illusts: [
                        {
                            id: '1001',
                            title: '海边',
                            user: {
                                id: '7',
                                name: '画师',
                                profile_image_urls: {
                                    px_170x170: 'https://img/avatar-7.jpg',
                                },
                            },
                            page_count: 2,
                            meta_pages: [
                                {
                                    image_urls: {
                                        original: 'https://img/1.jpg',
                                        square_medium: 'https://img/1_square.jpg',
                                    },
                                },
                                { image_urls: { original: 'https://img/2.jpg' } },
                            ],
                            tags: [{ name: '風景', translated_name: '风景' }],
                        },
                    ],
                    next_url: '/v1/user/bookmarks/illust?offset=60&limit=30',
                })
            }) as typeof fetch,
        })

        const page = await client.bookmarks(30, 30)

        expect(requestedUrl).toContain('/v1/user/bookmarks/illust')
        expect(requestedUrl).toContain('user_id=42')
        expect(requestedUrl).toContain('restrict=public')
        expect(requestedUrl).toContain('offset=30')
        expect(requestedUrl).toContain('limit=30')
        expect(requestedHeaders['X-Client-Time']).toMatch(/\+00:00$/)
        expect(requestedHeaders['X-Client-Hash']).toMatch(/^[0-9a-f]{32}$/)
        expect(page.illusts).toHaveLength(1)
        expect(page.illusts[0]).toMatchObject({
            id: '1001',
            title: '海边',
            userName: '画师',
            userId: '7',
            authorAvatarUrl: 'https://img/avatar-7.jpg',
            pageCount: 2,
            urls: ['https://img/1.jpg', 'https://img/2.jpg'],
            thumbUrl: 'https://img/1_square.jpg',
            tags: ['風景'],
            translatedTags: ['风景'],
        })
        expect(page.nextOffset).toBe(60)
    })

    it('缺少用户 ID 时拒绝请求', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => jsonResponse({ illusts: [] })) as typeof fetch,
        })

        await expect(client.bookmarks()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('缺少 next_url 时 nextOffset 为 null', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            userId: '42',
            minIntervalMs: 0,
            fetchImpl: (async () => jsonResponse({ illusts: [], next_url: null })) as typeof fetch,
        })

        await expect(client.bookmarks()).resolves.toEqual({ illusts: [], nextOffset: null })
    })
})

describe('Pixiv 收藏资料库', () => {
    it('分页拉取收藏并 UPSERT 到本地数据库', async () => {
        const db = createFixture()
        const requestedOffsets: number[] = []
        let usedToken = ''

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: (accessToken) => {
                usedToken = accessToken
                return {
                    bookmarks: async (offset = 0, _limit = 30, scope = 'public') => {
                        if (scope === 'private') {
                            return { illusts: [], nextOffset: null }
                        }
                        requestedOffsets.push(offset)
                        if (offset === 0) {
                            return {
                                illusts: [
                                    makeIllust('1001', '第一张'),
                                    makeIllust('1002', '第二张'),
                                ],
                                nextOffset: 30,
                            }
                        }
                        return {
                            illusts: [makeIllust('1003', '第三张')],
                            nextOffset: null,
                        }
                    },
                }
            },
        })

        expect(usedToken).toBe('access-token')
        expect(requestedOffsets).toEqual([0, 30])
        expect(result).toEqual({
            synced: 3,
            complete: true,
            authorsLinked: 0,
            skipped: 0,
            stoppedEarly: false,
            authors: 0,
            tags: 3,
        })

        const rows = db
            .prepare(
                `SELECT id, title, user_name, page_count, thumb_url, tags_json, updated_at
                 FROM pixiv_illusts ORDER BY id ASC`,
            )
            .all() as unknown as {
            id: string
            title: string
            user_name: string
            page_count: number
            thumb_url: string | null
            tags_json: string
            updated_at: number
        }[]
        expect(rows.map((row) => row.id)).toEqual(['1001', '1002', '1003'])
        expect(rows[0]).toMatchObject({
            title: '第一张',
            user_name: '画师',
            page_count: 2,
            thumb_url: 'https://img/1001_square.jpg',
            tags_json: JSON.stringify(['标签1001']),
        })
        expect(rows[0]?.updated_at).toEqual(expect.any(Number))
    })

    it('完整覆盖过之后，整页新鲜时只请求首页就收尾', async () => {
        const db = createFixture()
        const freshAt = Date.now()
        insertCachedIllust(db, '2001', freshAt)
        insertCachedIllust(db, '2002', freshAt)
        // 之前已经完整跑过一轮：首页整页命中即可说明没有新增收藏。
        seedLibraryCheckpoint(db, 'public', { depth: 2, complete: true })
        const offsets: number[] = []

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (offset = 0, _limit = 30, scope = 'public') => {
                    if (scope === 'private') {
                        return { illusts: [], nextOffset: null }
                    }
                    offsets.push(offset)
                    return {
                        illusts: [
                            makeIllust('2001', '上游标题 1'),
                            makeIllust('2002', '上游标题 2'),
                        ],
                        // 上游还有下一页，但整页命中后不应继续翻。
                        nextOffset: 30,
                    }
                },
            }),
        })

        expect(offsets).toEqual([0])
        // 整页命中直接收尾，这一页不再解码标签，入库计数保持 0。
        expect(result).toEqual({
            synced: 0,
            complete: true,
            authorsLinked: 0,
            skipped: 2,
            stoppedEarly: true,
            authors: 0,
            tags: 0,
        })
        // 标题保持缓存值，证明跳过的作品没有被 UPSERT。
        expect(readTitle(db, '2001')).toBe('缓存标题 2001')
    })

    it('作品经真实 UPSERT 写入秒级 fetched_at 后，下一轮整页命中新鲜缓存', async () => {
        const db = createFixture()
        const first = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (_offset = 0, _limit = 30, scope = 'public') => ({
                    illusts:
                        scope === 'private'
                            ? []
                            : [{ ...makeIllust('2601', '上游标题'), userId: '7' }],
                    nextOffset: null,
                }),
            }),
        })
        expect(first).toMatchObject({ synced: 1, skipped: 0, complete: true })
        const stored = db
            .prepare('SELECT fetched_at FROM pixiv_illusts WHERE id = ?')
            .get('2601') as { fetched_at: number }
        expect(stored.fetched_at).toBeLessThan(100_000_000_000)

        const offsets: number[] = []
        const second = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (offset = 0, _limit = 30, scope = 'public') => {
                    if (scope === 'public') {
                        offsets.push(offset)
                    }
                    return {
                        illusts:
                            scope === 'private'
                                ? []
                                : [{ ...makeIllust('2601', '新标题'), userId: '7' }],
                        nextOffset: 30,
                    }
                },
            }),
        })
        expect(offsets).toEqual([0])
        expect(second).toMatchObject({ synced: 0, skipped: 1, stoppedEarly: true })
        expect(readTitle(db, '2601')).toBe('上游标题')
    })

    it('还没完整覆盖过时，首页整页命中缓存也要继续往后翻', async () => {
        const db = createFixture()
        const freshAt = Date.now()
        insertCachedIllust(db, '2401', freshAt)
        const offsets: number[] = []

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (offset = 0, _limit = 30, scope = 'public') => {
                    if (scope === 'private') {
                        return { illusts: [], nextOffset: null }
                    }
                    offsets.push(offset)
                    if (offset === 0) {
                        return { illusts: [makeIllust('2401', '上游 2401')], nextOffset: 30 }
                    }
                    return { illusts: [makeIllust('2402', '上游 2402')], nextOffset: null }
                },
            }),
        })

        // 首页只是「已经见过」，不代表后面没有新收藏：必须翻到末尾才算完成。
        expect(offsets).toEqual([0, 30])
        expect(result).toMatchObject({ synced: 1, skipped: 1, complete: true, stoppedEarly: false })
    })

    it('单轮预算用尽时保留进度，下一轮继续把作品数拉满', async () => {
        const db = createFixture()
        const offsets: number[] = []
        /** 上游共 3 页（每页 2 条），最后一页 nextOffset 为 null。 */
        const clientFactory = (): {
            bookmarks: (offset?: number) => Promise<{
                illusts: PixivIllustDetail[]
                nextOffset: number | null
            }>
        } => ({
            bookmarks: async (offset = 0, _limit = 30, scope = 'public') => {
                if (scope === 'private') {
                    return { illusts: [], nextOffset: null }
                }
                offsets.push(offset)
                const ids = [offset + 1, offset + 2]
                return {
                    illusts: ids.map((id) => makeIllust(String(2500 + id), `上游 25${String(id)}`)),
                    nextOffset: offset >= 4 ? null : offset + 2,
                }
            },
        })

        const first = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            pageBudget: 1,
            clientFactory,
        })
        expect(first).toMatchObject({ synced: 2, complete: false })

        const second = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            pageBudget: 5,
            clientFactory,
        })
        expect(second).toMatchObject({ synced: 4, complete: true })
        // 第一轮写 2 条，第二轮从断点深度继续把剩余 4 条补上，不从首页重扫。
        const total = db.prepare('SELECT COUNT(*) AS total FROM pixiv_illusts').get() as {
            total: number
        }
        expect(total.total).toBe(6)
        expect(offsets).toEqual([0, 2, 4])
    })

    it('只有部分命中时继续翻页并统计 skipped', async () => {
        const db = createFixture()
        insertCachedIllust(db, '2101', Date.now())
        const offsets: number[] = []

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (offset = 0, _limit = 30, scope = 'public') => {
                    if (scope === 'private') {
                        return { illusts: [], nextOffset: null }
                    }
                    offsets.push(offset)
                    if (offset === 0) {
                        return {
                            illusts: [
                                makeIllust('2101', '上游 2101'),
                                makeIllust('2102', '上游 2102'),
                            ],
                            nextOffset: 30,
                        }
                    }
                    return { illusts: [makeIllust('2103', '上游 2103')], nextOffset: null }
                },
            }),
        })

        expect(offsets).toEqual([0, 30])
        expect(result).toEqual({
            synced: 2,
            complete: true,
            authorsLinked: 1,
            skipped: 1,
            stoppedEarly: false,
            authors: 0,
            tags: 3,
        })
    })

    it('超过 24 小时的缓存不再跳过', async () => {
        const db = createFixture()
        insertCachedIllust(db, '2201', Date.now() - 25 * 60 * 60 * 1000)

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (_offset = 0, _limit = 30, scope = 'public') => ({
                    illusts: scope === 'private' ? [] : [makeIllust('2201', '上游 2201')],
                    nextOffset: null,
                }),
            }),
        })

        expect(result).toEqual({
            synced: 1,
            complete: true,
            authorsLinked: 0,
            skipped: 0,
            stoppedEarly: false,
            authors: 0,
            tags: 1,
        })
        expect(readTitle(db, '2201')).toBe('上游 2201')
    })

    it('缺作者 ID 的缓存不算完整，会重新写入', async () => {
        const db = createFixture()
        insertCachedIllust(db, '2301', Date.now(), null)

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (_offset = 0, _limit = 30, scope = 'public') => ({
                    illusts: scope === 'private' ? [] : [makeIllust('2301', '上游 2301')],
                    nextOffset: null,
                }),
            }),
        })

        expect(result).toEqual({
            synced: 1,
            complete: true,
            authorsLinked: 0,
            skipped: 0,
            stoppedEarly: false,
            authors: 0,
            tags: 1,
        })
        expect(readTitle(db, '2301')).toBe('上游 2301')
    })

    it('详情里的作者与标签全部入库，已有标签资料不被覆盖', async () => {
        const db = createFixture()
        db.prepare(
            'INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_fetched_at) VALUES (?, ?, ?, ?)',
        ).run('标签1001', '译名保留', 'https://img/cover.jpg', 777)
        const illust: PixivIllustDetail = {
            ...makeIllust('1001', '带作者'),
            userId: '7',
            tags: ['标签1001', '新标签'],
        }
        const other: PixivIllustDetail = {
            ...makeIllust('1002', '同作者'),
            userId: '7',
            tags: ['新标签'],
        }

        const result = await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (_offset = 0, _limit = 30, scope = 'public') => ({
                    illusts: scope === 'private' ? [] : [illust, other],
                    nextOffset: null,
                }),
            }),
        })

        expect(result).toMatchObject({ synced: 2, authors: 1, tags: 2 })
        const author = db
            .prepare(
                'SELECT user_name, avatar_url, cover_url, fetched_at FROM pixiv_authors WHERE user_id = ?',
            )
            .get('7') as {
            user_name: string
            avatar_url: string | null
            cover_url: string | null
            fetched_at: number
        }
        // 作者摘要字段与封面：封面写作品方形缩略图，资料补全时间保持 0。
        expect(author).toEqual({
            user_name: '画师',
            avatar_url: null,
            cover_url: 'https://img/1001_square.jpg',
            fetched_at: 0,
        })
        const tags = db
            .prepare(
                'SELECT tag, translated_name, cover_url, cover_fetched_at FROM pixiv_tags ORDER BY tag ASC',
            )
            .all() as unknown as {
            tag: string
            translated_name: string
            cover_url: string | null
            cover_fetched_at: number
        }[]
        expect(tags.map((row) => row.tag)).toEqual(['新标签', '标签1001'])
        // 已有资料行原样保留，新标签以空资料行入库。
        expect(tags[1]).toEqual({
            tag: '标签1001',
            translated_name: '译名保留',
            cover_url: 'https://img/cover.jpg',
            cover_fetched_at: 777,
        })
        expect(tags[0]).toEqual({
            tag: '新标签',
            translated_name: '',
            cover_url: null,
            cover_fetched_at: 0,
        })
    })

    it('同步写入完整作品列（作者 ID、译名标签与分P 地址）', async () => {
        const db = createFixture()
        const illust: PixivIllustDetail = {
            ...makeIllust('1101', '完整写入'),
            userId: '7',
            translatedTags: ['complete'],
            isUgoira: true,
        }

        await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async () => ({ illusts: [illust], nextOffset: null }),
            }),
        })

        const row = db
            .prepare(
                `SELECT user_id, translated_tags_json, page_urls_json, is_ugoira, fetched_at, status
                 FROM pixiv_illusts WHERE id = ?`,
            )
            .get('1101') as {
            user_id: string | null
            translated_tags_json: string
            page_urls_json: string
            is_ugoira: number
            fetched_at: number
            status: string
        }
        expect(row.user_id).toBe('7')
        expect(JSON.parse(row.translated_tags_json)).toEqual(['complete'])
        expect(JSON.parse(row.page_urls_json)).toEqual([
            'https://img/1101_p0.jpg',
            'https://img/1101_p1.jpg',
        ])
        expect(row.is_ugoira).toBe(1)
        expect(row.fetched_at).toBeGreaterThan(0)
        expect(row.status).toBe('ok')
    })

    it('按 updated_at 与 id 倒序游标分页', async () => {
        const db = createFixture()
        await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async () => ({
                    illusts: [
                        makeIllust('1001', '第一张'),
                        makeIllust('1002', '第二张'),
                        makeIllust('1003', '第三张'),
                    ],
                    nextOffset: null,
                }),
            }),
        })
        const syncedAt = (
            db.prepare('SELECT MAX(updated_at) AS value FROM pixiv_illusts').get() as {
                value: number
            }
        ).value
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, thumb_url, tags_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run('0999', '更早的一张', '画师', 1, null, '[]', syncedAt - 1000)

        const first = await listPixivIllusts(db, null, 2)
        expect(first.items.map((item) => item.id)).toEqual(['1003', '1002'])
        expect(first.items[0]).toMatchObject({
            title: '第三张',
            userName: '画师',
            pageCount: 2,
            thumbUrl: 'https://img/1003_square.jpg',
            tags: ['标签1003'],
        })
        expect(first.nextCursor).toBe(`${String(syncedAt)}:1002`)

        const second = await listPixivIllusts(db, first.nextCursor, 2)
        expect(second.items.map((item) => item.id)).toEqual(['1001', '0999'])
        expect(second.items[1]).toMatchObject({ title: '更早的一张', tags: [] })
        expect(second.nextCursor).toBeNull()
    })

    it('游标格式错误时返回 BAD_REQUEST', async () => {
        const db = createFixture()
        await expect(listPixivIllusts(db, 'broken')).rejects.toMatchObject({
            code: 'BAD_REQUEST',
        })
    })
})

describe('资料库本地资料复用', () => {
    it('收藏列表自带作者头像时直接入库，不额外请求资料接口', async () => {
        const db = createFixture()
        const illust: PixivIllustDetail = {
            ...makeIllust('3001', '带头像'),
            userId: '7',
            authorAvatarUrl: 'https://i.pximg.net/avatar-7.png',
        }
        let calls = 0

        await syncPixivLibrary({
            database: db,
            dataDir: dataDir as string,
            clientFactory: () => ({
                bookmarks: async (_offset = 0, _limit = 30, scope = 'public') => {
                    calls += 1
                    return {
                        illusts: scope === 'private' ? [] : [illust],
                        nextOffset: null,
                    }
                },
            }),
        })

        // 只发收藏列表请求，头像地址直接来自响应，不再回源作者资料。
        expect(calls).toBe(2)
        const author = db
            .prepare(
                'SELECT user_name, avatar_url, fetched_at FROM pixiv_authors WHERE user_id = ?',
            )
            .get('7') as { user_name: string; avatar_url: string | null; fetched_at: number }
        expect(author).toEqual({
            user_name: '画师',
            avatar_url: 'https://i.pximg.net/avatar-7.png',
            fetched_at: 0,
        })
    })
})
