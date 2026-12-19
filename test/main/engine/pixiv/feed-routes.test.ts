/**
 * Pixiv 在线推荐流与数据清理路由：走真实引擎，覆盖三种流的映射、未登录错误、
 * 清理后按设置重新同步，以及收藏可见性取设置值。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { createEngine, type Engine } from '../../../helpers/pixiv-engine.ts'
import {
    PixivClient,
    type PixivIllustDetail,
    type PixivIllustListPage,
} from '../../../../src/main/engine/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/engine/pixiv/credentials.ts'
import { loadSettings, saveSettings } from '../../../../src/main/engine/data/settings'

let dataDir: string | undefined
let engine: Engine | undefined
let database: AppDatabase | undefined

/**
 * 构造上游插画详情。
 *
 * @param id 插画 ID
 * @returns 插画详情
 */
function makeDetail(id: string): PixivIllustDetail {
    return {
        id,
        title: `作品 ${id}`,
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount: 1,
        urls: [`https://img/${id}_p0.jpg`],
        thumbUrl: `https://img/${id}_sq.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

/**
 * 构造统一的列表分页。
 *
 * @param ids 插画 ID
 * @param nextOffset 下一页偏移
 * @returns 列表分页
 */
function makePage(ids: string[], nextOffset: number | null): PixivIllustListPage {
    return { illusts: ids.map((id) => makeDetail(id)), nextOffset }
}

/**
 * 启动临时引擎。
 *
 * @param options 参数
 * @param options.loggedIn 是否保存凭据
 * @returns 引擎实例
 */
async function createFixture(options: { loggedIn: boolean }): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-feed-'))
    engine = await createEngine({
        dataDir,
        seedSample: false,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    if (options.loggedIn) {
        savePixivCredentials(dataDir, {
            refreshToken: 'refresh-token',
            accessToken: 'access-token',
            accessTokenExpiresAt: Date.now() + 3600_000,
            lastSyncAt: null,
            userId: '42',
        })
    }
    return engine
}

/**
 * 把查询参数拼成完整路径。
 *
 * @param path 路径
 * @param query 查询参数
 * @returns 带查询串的路径
 */
function withQuery(path: string, query: Record<string, unknown>): string {
    const search = new URLSearchParams(
        Object.entries(query).map(([key, value]) => [key, String(value)]),
    ).toString()
    return search.length > 0 ? `${path}?${search}` : path
}

/**
 * 调用引擎路由并断言成功。
 *
 * @param path 路径
 * @param method 方法
 * @param body 请求体
 * @param query 查询参数（拼进路径，路由器从路径解析）
 * @returns 响应数据
 */
async function call<T>(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
    query: Record<string, unknown> = {},
): Promise<T> {
    const response = await engine!.handle({
        id: 'r',
        method,
        path: withQuery(path, query),
        params: {},
        query: {},
        body,
    })
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data as T
}

/**
 * 调用引擎路由并返回原始响应。
 *
 * @param path 路径
 * @param method 方法
 * @param body 请求体
 * @param query 查询参数
 * @returns 响应信封
 */
async function raw(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
    query: Record<string, unknown> = {},
): Promise<{ ok: boolean; error?: { code: string; message: string } }> {
    const response = await engine!.handle({
        id: 'r',
        method,
        path: withQuery(path, query),
        params: {},
        query: {},
        body,
    })
    return response as { ok: boolean; error?: { code: string; message: string } }
}

/**
 * 替换客户端的三个上游列表方法，模拟推荐、榜单与最新。
 *
 * 推荐流带 next_url（有下一页），榜单与最新不带（不翻页）。
 *
 * @returns 无
 */
function mockUpstream(): void {
    vi.spyOn(PixivClient.prototype, 'illustRecommended').mockImplementation(
        async (offset = 0, limit = 30) => makePage(['401', '402'], offset + limit),
    )
    vi.spyOn(PixivClient.prototype, 'illustRanking').mockImplementation(async () =>
        makePage(['501'], null),
    )
    vi.spyOn(PixivClient.prototype, 'illustNew').mockImplementation(async () =>
        makePage(['601', '602'], null),
    )
}

afterEach(() => {
    vi.restoreAllMocks()
    database?.close()
    database = undefined
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
})

describe('Pixiv 在线推荐流路由', () => {
    it('三种流都映射成在线作品分页，且不写入本地资料库', async () => {
        await createFixture({ loggedIn: true })
        mockUpstream()

        const recommend = await call<{
            items: { illustId: string; thumbUrl: string | null; bookmarked: boolean }[]
            nextCursor: string | null
        }>('/pixiv/feed', 'GET')
        expect(recommend.items.map((item) => item.illustId)).toEqual(['401', '402'])
        expect(recommend.nextCursor).toBe('30')
        expect(recommend.items[0]).toMatchObject({
            thumbUrl: 'https://img/401_sq.jpg',
            bookmarked: false,
        })

        const ranking = await call<{ items: { illustId: string }[]; nextCursor: string | null }>(
            '/pixiv/feed',
            'GET',
            undefined,
            { kind: 'ranking', limit: 10 },
        )
        expect(ranking.items.map((item) => item.illustId)).toEqual(['501'])
        // 上游没有 next_url 时不翻页。
        expect(ranking.nextCursor).toBeNull()

        const latest = await call<{ items: { illustId: string }[]; nextCursor: string | null }>(
            '/pixiv/feed',
            'GET',
            undefined,
            { kind: 'new', limit: 60 },
        )
        expect(latest.items).toHaveLength(2)
        expect(latest.nextCursor).toBeNull()

        database = openAppDatabase(join(dataDir as string, 'app.db'))
        const stored = database.prepare('SELECT COUNT(*) AS total FROM pixiv_illusts').get() as {
            total: number
        }
        expect(stored.total).toBe(0)
    })

    it('游标按上游 offset 解析后传给推荐接口', async () => {
        await createFixture({ loggedIn: true })
        const calls: Array<[number, number]> = []
        vi.spyOn(PixivClient.prototype, 'illustRecommended').mockImplementation(
            async (offset = 0, limit = 30) => {
                calls.push([offset, limit])
                return makePage(['701'], null)
            },
        )

        const page = await call<{ items: { illustId: string }[]; nextCursor: string | null }>(
            '/pixiv/feed',
            'GET',
            undefined,
            { cursor: '30', limit: 15 },
        )
        expect(calls).toEqual([[30, 15]])
        expect(page.items.map((item) => item.illustId)).toEqual(['701'])
        expect(page.nextCursor).toBeNull()
    })

    it('相关作品路由把上游推荐映射成在线作品分页', async () => {
        await createFixture({ loggedIn: true })
        const calls: Array<[string, number, number]> = []
        vi.spyOn(PixivClient.prototype, 'relatedIllusts').mockImplementation(
            async (illustId: string, offset = 0, limit = 30) => {
                calls.push([illustId, offset, limit])
                return makePage(['901', '902'], offset + limit)
            },
        )

        const page = await call<{ items: { illustId: string }[]; nextCursor: string | null }>(
            '/pixiv/illusts/901/related',
            'GET',
            undefined,
            { limit: 30 },
        )
        expect(calls).toEqual([['901', 0, 30]])
        expect(page.items.map((item) => item.illustId)).toEqual(['901', '902'])
        expect(page.nextCursor).toBe('30')
    })

    it('排行榜模式与日期、搜索对象与联想词都按参数透传上游', async () => {
        await createFixture({ loggedIn: true })
        const rankingCalls: { mode?: string; date?: string }[] = []
        vi.spyOn(PixivClient.prototype, 'illustRanking').mockImplementation(
            async (_offset = 0, _limit = 30, mode = 'day', date?: string) => {
                rankingCalls.push({ mode, ...(date === undefined ? {} : { date }) })
                return makePage(['911'], null)
            },
        )
        const searchCalls: { target?: string; order?: string }[] = []
        vi.spyOn(PixivClient.prototype, 'searchIllust').mockImplementation(async (options) => {
            searchCalls.push({ target: options.searchTarget, order: options.order })
            return { ...makePage(['912'], null), tagTranslations: [] }
        })
        vi.spyOn(PixivClient.prototype, 'searchAutocomplete').mockImplementation(async (word) => [
            `${word} 推荐`,
        ])
        vi.spyOn(PixivClient.prototype, 'trendingTags').mockImplementation(async () => [
            { tag: '風景', translatedName: '风景' },
        ])

        const ranking = await call<{ items: { illustId: string }[] }>(
            '/pixiv/feed',
            'GET',
            undefined,
            { kind: 'ranking', mode: 'week', date: '2026-12-01' },
        )
        expect(ranking.items.map((item) => item.illustId)).toEqual(['911'])
        expect(rankingCalls[0]).toEqual({ mode: 'week', date: '2026-12-01' })

        await call('/pixiv/search', 'GET', undefined, {
            word: '風景',
            target: 'exact_tags',
            sort: 'old',
        })
        expect(searchCalls[0]).toEqual({ target: 'exact_match_for_tags', order: 'date_asc' })

        const suggest = await call<{ words: string[] }>('/pixiv/search/suggest', 'GET', undefined, {
            word: '風',
        })
        expect(suggest.words).toEqual(['風 推荐'])

        const trending = await call<{ items: { tag: string; translatedName: string }[] }>(
            '/pixiv/trending-tags',
            'GET',
        )
        expect(trending.items).toEqual([{ tag: '風景', translatedName: '风景' }])
    })

    it('评论、推荐画师与特辑路由映射成契约分页', async () => {
        await createFixture({ loggedIn: true })
        vi.spyOn(PixivClient.prototype, 'comments').mockImplementation(async () => ({
            comments: [
                {
                    id: '11',
                    content: '很好',
                    userId: '9',
                    userName: '评论者',
                    avatarUrl: null,
                    parentCommentId: null,
                    created: '2026-01-01T00:00:00+09:00',
                    hasReplies: false,
                },
            ],
            nextOffset: 20,
        }))
        vi.spyOn(PixivClient.prototype, 'addComment').mockImplementation(async () => ({
            id: '12',
            created: '2026-01-02',
        }))
        vi.spyOn(PixivClient.prototype, 'usersRecommended').mockImplementation(async () => ({
            users: [
                {
                    userId: '7',
                    userName: '画师',
                    account: '',
                    avatarUrl: null,
                    following: false,
                },
            ],
            nextOffset: null,
        }))
        vi.spyOn(PixivClient.prototype, 'spotlight').mockImplementation(async () => ({
            items: [
                {
                    id: '3',
                    title: '特辑',
                    thumbnail: null,
                    articleUrl: 'https://article',
                    publishDate: '2026-01-01',
                },
            ],
            nextOffset: null,
        }))

        const comments = await call<{ items: { id: string }[]; nextCursor: string | null }>(
            '/pixiv/illusts/123/comments',
            'GET',
            undefined,
            { limit: 20 },
        )
        expect(comments.items.map((item) => item.id)).toEqual(['11'])
        expect(comments.nextCursor).toBe('20')

        const added = await call<{ id: string }>('/pixiv/illusts/123/comments', 'POST', {
            comment: '新评论',
        })
        expect(added.id).toBe('12')

        const users = await call<{ items: { userId: string }[] }>('/pixiv/users/recommended', 'GET')
        expect(users.items.map((item) => item.userId)).toEqual(['7'])

        const spotlight = await call<{ items: { articleUrl: string }[] }>('/pixiv/spotlight', 'GET')
        expect(spotlight.items[0]?.articleUrl).toBe('https://article')
    })

    it('未登录时抛出与其它 Pixiv 路由一致的登录引导错误', async () => {
        await createFixture({ loggedIn: false })
        const response = await raw('/pixiv/feed', 'GET', undefined, { kind: 'ranking' })
        expect(response.ok).toBe(false)
        expect(response.error).toMatchObject({ code: 'UNAVAILABLE', message: '请先登录 Pixiv' })
    })
})

describe('读取时静默清理旧格式', () => {
    it('列表读取自动删除缺少作者 ID 的作品与关联', async () => {
        await createFixture({ loggedIn: false })
        database = openAppDatabase(join(dataDir as string, 'app.db'))
        const insertWork = database.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, updated_at)
             VALUES (?, ?, '画师', ?, 1, 1000)`,
        )
        insertWork.run('801', '作品 801', '77')
        insertWork.run('802', '作品 802', null)
        insertWork.run('803', '作品 803', '')
        const insertLink = database.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, 0)',
        )
        insertLink.run('a1', 1, '801')
        insertLink.run('a1', 2, '802')
        insertLink.run('a1', 3, '803')
        database.close()
        database = undefined

        const page = await call<{ items: { illustId: string }[] }>('/pixiv/works?limit=10', 'GET')
        expect(page.items.map((item) => item.illustId)).toEqual(['801'])

        database = openAppDatabase(join(dataDir as string, 'app.db'))
        const works = database.prepare('SELECT id FROM pixiv_illusts').all() as unknown as {
            id: string
        }[]
        expect(works.map((row) => row.id)).toEqual(['801'])
        const links = database.prepare('SELECT illust_id FROM pixiv_links').all() as unknown as {
            illust_id: string
        }[]
        expect(links.map((row) => row.illust_id)).toEqual(['801'])
        // 清理不删除相册资产。
        const assets = database.prepare('SELECT COUNT(*) AS total FROM assets').get() as {
            total: number
        }
        expect(assets.total).toBe(0)
    })
})

describe('Pixiv 收藏可见性取自设置', () => {
    it('默认私有：即使请求体显式传 public 也按设置写入', async () => {
        await createFixture({ loggedIn: true })
        const calls: Array<[string, boolean, string]> = []
        vi.spyOn(PixivClient.prototype, 'setBookmark').mockImplementation(
            async (illustId: string, bookmarked: boolean, restrict = 'public') => {
                calls.push([illustId, bookmarked, restrict])
                return { bookmarked, restrict }
            },
        )

        const result = await call<{ bookmarked: boolean; restrict: string }>(
            '/pixiv/illust/12345678/bookmark',
            'POST',
            { bookmarked: true, restrict: 'public' },
        )
        expect(calls).toEqual([['12345678', true, 'private']])
        expect(result).toEqual({ bookmarked: true, restrict: 'private' })
    })

    it('设置改成 public 后按公开写入', async () => {
        await createFixture({ loggedIn: true })
        saveSettings(dataDir as string, {
            ...loadSettings(dataDir as string),
            pixivBookmarkRestrict: 'public',
        })
        const calls: Array<[string, boolean, string]> = []
        vi.spyOn(PixivClient.prototype, 'setBookmark').mockImplementation(
            async (illustId: string, bookmarked: boolean, restrict = 'public') => {
                calls.push([illustId, bookmarked, restrict])
                return { bookmarked, restrict }
            },
        )

        const result = await call<{ bookmarked: boolean; restrict: string }>(
            '/pixiv/illust/12345678/bookmark',
            'POST',
            { bookmarked: true },
        )
        expect(calls).toEqual([['12345678', true, 'public']])
        expect(result.restrict).toBe('public')
    })
})
