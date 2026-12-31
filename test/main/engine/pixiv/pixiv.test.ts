import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import { isPixivRateLimitError, PixivClient } from '../../../../src/main/domain/pixiv/client.ts'
import {
    clearPixivCredentials,
    ensurePixivCredentials,
    exchangeRefreshToken,
    readPixivCredentials,
    savePixivCredentials,
} from '../../../../src/main/domain/pixiv/credentials.ts'
import { readPixivStatus } from '../../../../src/main/domain/pixiv/status.ts'
import { pixivCredentialsFile } from '../../../../src/main/domain/pixiv/paths.ts'

const detailPayload = {
    illust: {
        id: '123456',
        title: '海边',
        user: { name: '画师' },
        page_count: 2,
        meta_pages: [
            { image_urls: { original: 'https://img/1.jpg' } },
            { image_urls: { original: 'https://img/2.jpg' } },
        ],
        tags: [{ name: '風景', translated_name: '风景' }, { name: '海' }],
    },
}

/**
 * 创建响应。
 *
 * @param body 响应体
 * @param status 状态码
 * @returns 响应
 */
function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    })
}

describe('Pixiv 客户端', () => {
    it('解析插画详情', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => jsonResponse(detailPayload)) as typeof fetch,
        })
        const detail = await client.illustDetail('123456')
        expect(detail).toMatchObject({
            id: '123456',
            title: '海边',
            userName: '画师',
            pageCount: 2,
            urls: ['https://img/1.jpg', 'https://img/2.jpg'],
            tags: ['風景', '海'],
            translatedTags: ['风景'],
        })
    })

    it('200 但响应体缺少作品数据时按可重试的 UNAVAILABLE 处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => jsonResponse({ error: true })) as typeof fetch,
        })
        await expect(client.illustDetail('123456')).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('响应体不是 JSON 时同样按 UNAVAILABLE 处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                new Response('<html>blocked</html>', { status: 200 })) as unknown as typeof fetch,
        })
        await expect(client.illustDetail('123456')).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('响应体是数组时按 UNAVAILABLE 处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => jsonResponse([])) as typeof fetch,
        })
        await expect(client.illustDetail('123456')).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('列表响应的 illusts 不是数组时按 UNAVAILABLE 处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => jsonResponse({ illusts: { bad: true } })) as typeof fetch,
        })
        await expect(client.userIllusts('42')).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('作品详情的分页结构非法时按 UNAVAILABLE 处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({ illust: { id: '1', meta_pages: 'oops' } })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('收藏状态响应不是 JSON 时按 UNAVAILABLE 处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                new Response('<html>blocked</html>', { status: 200 })) as unknown as typeof fetch,
        })
        await expect(client.bookmarkState('123456')).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('429 后按退避重试成功', async () => {
        let calls = 0
        const sleeps: number[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => {
                calls += 1
                if (calls === 1) {
                    return new Response('', { status: 429, headers: { 'retry-after': '1' } })
                }
                return jsonResponse(detailPayload)
            }) as typeof fetch,
            sleep: async (ms) => {
                sleeps.push(ms)
            },
        })

        const detail = await client.illustDetail('123456')
        expect(calls).toBe(2)
        expect(detail.id).toBe('123456')
        // 触发 429 后自适应间隔抬到 2000ms，等待取冷却与自适应间隔的较大者。
        expect(sleeps).toHaveLength(1)
        expect(sleeps[0]).toBeGreaterThanOrEqual(1_900)
        expect(sleeps[0]).toBeLessThanOrEqual(2_100)
    })

    it('关注走 /v1/user/follow/add 并带 restrict，取关走 delete', async () => {
        const requests: { url: string; body: string }[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
                requests.push({ url: String(input), body: String(init?.body ?? '') })
                return jsonResponse({ is_followed: true })
            }) as typeof fetch,
        })

        await expect(client.followUser('77', true)).resolves.toEqual({ following: true })
        expect(requests[0]?.url).toContain('/v1/user/follow/add')
        expect(requests[0]?.body).toContain('user_id=77')
        expect(requests[0]?.body).toContain('restrict=public')

        await expect(client.followUser('77', false)).resolves.toEqual({ following: true })
        expect(requests[1]?.url).toContain('/v1/user/follow/delete')
        expect(requests[1]?.body).toBe('user_id=77')
    })

    it('作者详情缺少 is_followed 时关注状态记为未知', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({ user: { id: '77', name: '画师' } })) as typeof fetch,
        })
        const detail = await client.userDetail('77')
        expect(detail.following).toBeNull()
    })

    it('作者详情优先使用 profile.background_image_url 作为封面', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({
                    user: { id: '77', name: '画师' },
                    profile: {
                        background_image_url: 'https://bg',
                        image_urls: { big: 'https://cover' },
                    },
                })) as typeof fetch,
        })
        const detail = await client.userDetail('77')
        expect(detail.coverUrl).toBe('https://bg')
    })

    it('作者详情缺少 background_image_url 时回退插画封面', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({
                    user: { id: '77', name: '画师' },
                    profile: { image_urls: { big: 'https://cover' } },
                })) as typeof fetch,
        })
        const detail = await client.userDetail('77')
        expect(detail.coverUrl).toBe('https://cover')
    })

    it('作者详情从顶层 profile 读取封面、作品与关注/粉丝统计', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({
                    user: { id: '88', name: '画师', account: 'artist', comment: '签名' },
                    profile: {
                        total_illusts: 12,
                        total_follow_users: 34,
                        total_follower: 56,
                        background_image_url: 'https://bg/top',
                    },
                })) as typeof fetch,
        })
        const detail = await client.userDetail('88')
        expect(detail).toMatchObject({
            userId: '88',
            userName: '画师',
            account: 'artist',
            comment: '签名',
            coverUrl: 'https://bg/top',
            totalWorks: 12,
            followingCount: 34,
            followerCount: 56,
        })
    })

    it('统计字段缺失时返回 null 而不是 0', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({ user: { id: '89', name: '画师' } })) as typeof fetch,
        })
        const detail = await client.userDetail('89')
        expect(detail.followingCount).toBeNull()
        expect(detail.followerCount).toBeNull()
    })

    it('收藏与关注请求不带 limit，并按 next_url 的 offset 翻页', async () => {
        const urls: string[] = []
        const client = new PixivClient({
            accessToken: 'token',
            userId: '42',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                const url = String(input)
                urls.push(url)
                if (url.includes('/v1/user/bookmarks/illust')) {
                    return jsonResponse({
                        illusts: [detailPayload.illust],
                        next_url:
                            'https://app-api.pixiv.net/v1/user/bookmarks/illust?user_id=42&offset=30&restrict=public',
                    })
                }
                if (url.includes('/v1/user/following') || url.includes('/v1/user/follower')) {
                    return jsonResponse({
                        user_previews: [
                            {
                                user: {
                                    id: '7',
                                    name: '画师',
                                    account: 'p',
                                    profile_image_urls: { px_170x170: 'https://a' },
                                },
                            },
                        ],
                        next_url:
                            'https://app-api.pixiv.net/v1/user/following?user_id=42&offset=30',
                    })
                }
                return jsonResponse({})
            }) as typeof fetch,
        })

        const bookmarks = await client.bookmarks(0, 60, 'public')
        expect(urls[0]).toContain('/v1/user/bookmarks/illust?')
        expect(urls[0]).toContain('user_id=42')
        expect(urls[0]).toContain('restrict=public')
        expect(urls[0]).toContain('offset=0')
        expect(urls[0]).not.toContain('limit=')
        expect(bookmarks.nextOffset).toBe(30)

        const following = await client.following(0, 60)
        expect(urls[1]).toContain('/v1/user/following?')
        expect(urls[1]).toContain('user_id=42')
        expect(urls[1]).not.toContain('limit=')
        expect(following.users[0]).toMatchObject({ userId: '7', userName: '画师' })
        expect(following.nextOffset).toBe(30)

        const followers = await client.followers(0, 60)
        expect(urls[2]).toContain('/v1/user/follower?')
        expect(urls[2]).not.toContain('limit=')
        expect(followers.nextOffset).toBe(30)
    })

    it('403 带限流头时按限流重试，不判定登录失效', async () => {
        let calls = 0
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            sleep: async () => undefined,
            fetchImpl: (async () => {
                calls += 1
                if (calls === 1) {
                    return new Response('', {
                        status: 403,
                        headers: { 'retry-after': '1' },
                    })
                }
                return jsonResponse(detailPayload)
            }) as typeof fetch,
        })
        const detail = await client.illustDetail('123456')
        expect(detail.id).toBe('123456')
        expect(calls).toBe(2)
    })

    it('凭证续期后仍 403 归为风控限流，而不是登录失效', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            sleep: async () => undefined,
            onUnauthorized: async () => 'fresh-token',
            fetchImpl: (async () => new Response('', { status: 403 })) as typeof fetch,
        })
        // 不能抛 UNAUTHORIZED：同步层看到限流会等待后重试，看到登录失效才会停。
        await expect(client.illustDetail('123456')).rejects.toSatisfy((error: unknown) =>
            isPixivRateLimitError(error),
        )
    })

    it('403 带无权语义时按内容不可访问处理，不触发全局冷却', async () => {
        let calls = 0
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            sleep: async () => undefined,
            onUnauthorized: async () => 'fresh-token',
            fetchImpl: (async () => {
                calls += 1
                return jsonResponse(
                    { error: { reason: 'illust_not_found', message: '作品が見つかりません' } },
                    403,
                )
            }) as typeof fetch,
        })
        await expect(client.illustDetail('123456')).rejects.toMatchObject({
            code: 'NOT_FOUND',
        })
        // 一次无权限访问不该触发续期，更不该把客户端拖进全局冷却。
        expect(calls).toBe(1)
    })

    it('403 带限流语义时仍按风控处理', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            sleep: async () => undefined,
            onUnauthorized: async () => 'fresh-token',
            fetchImpl: (async () =>
                jsonResponse({ error: { reason: 'rate_limit' } }, 403)) as typeof fetch,
        })
        await expect(client.illustDetail('123456')).rejects.toSatisfy((error: unknown) =>
            isPixivRateLimitError(error),
        )
    })

    it('鉴权失效与作品删除返回明确错误', async () => {
        const unauthorized = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => new Response('', { status: 401 })) as typeof fetch,
        })
        await expect(unauthorized.illustDetail('1')).rejects.toThrow('登录已失效')

        const missing = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch,
        })
        await expect(missing.illustDetail('1')).rejects.toThrow('不存在')
    })

    it('400 OAuth 时按令牌失效处理并用续期令牌重放', async () => {
        let calls = 0
        const client = new PixivClient({
            accessToken: 'old-token',
            minIntervalMs: 0,
            onUnauthorized: async () => 'new-token',
            fetchImpl: (async () => {
                calls += 1
                if (calls === 1) {
                    return new Response(JSON.stringify({ error: 'OAuth' }), { status: 400 })
                }
                return jsonResponse(detailPayload)
            }) as typeof fetch,
        })
        const detail = await client.illustDetail('123456')
        expect(calls).toBe(2)
        expect(detail.id).toBe('123456')
    })

    it('400 invalid_grant 在无法续期时归为登录失效', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                new Response(JSON.stringify({ error: 'invalid_grant' }), {
                    status: 400,
                })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toThrow('登录已失效')
    })

    it('400 Limit 被判为限流，交给任务中心等待重试', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            sleep: async () => undefined,
            fetchImpl: (async () =>
                new Response(JSON.stringify({ error: 'Limit' }), { status: 400 })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toSatisfy((error: unknown) =>
            isPixivRateLimitError(error),
        )
    })

    it('400 Limit 按 Retry-After 秒数换算成毫秒冷却', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            sleep: async () => undefined,
            fetchImpl: (async () =>
                new Response(JSON.stringify({ error: 'Limit' }), {
                    status: 400,
                    headers: { 'retry-after': '2' },
                })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toSatisfy((error: unknown) =>
            isPixivRateLimitError(error),
        )
        // Retry-After 是秒：2 秒必须落成 2000ms 冷却，而不是 2ms。
        const remaining = client.rateLimitRemainingMs()
        expect(remaining).toBeGreaterThan(1_500)
        expect(remaining).toBeLessThanOrEqual(2_000)
    })

    it('限流冷却与自适应间隔按客户端实例隔离', async () => {
        const limited = new PixivClient({
            accessToken: 'token-a',
            minIntervalMs: 0,
            maxRetries: 0,
            sleep: async () => undefined,
            fetchImpl: (async () =>
                new Response(JSON.stringify({ error: 'Limit' }), {
                    status: 400,
                    headers: { 'retry-after': '60' },
                })) as typeof fetch,
        })
        await expect(limited.illustDetail('1')).rejects.toSatisfy((error: unknown) =>
            isPixivRateLimitError(error),
        )
        expect(limited.rateLimitRemainingMs()).toBeGreaterThan(50_000)

        let slept = 0
        const other = new PixivClient({
            accessToken: 'token-b',
            minIntervalMs: 0,
            sleep: async (ms) => {
                slept += ms
            },
            fetchImpl: (async () => jsonResponse(detailPayload)) as typeof fetch,
        })
        expect(other.rateLimitRemainingMs()).toBe(0)
        await other.illustDetail('1')
        expect(slept).toBe(0)

        limited.resetRateLimitState()
        expect(limited.rateLimitRemainingMs()).toBe(0)
    })

    it('限流冷却与请求间隔统一使用注入时钟', async () => {
        let clock = 1_000_000
        const waits: number[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            maxRetries: 0,
            now: () => clock,
            sleep: async (ms) => {
                waits.push(ms)
                clock += ms
            },
            fetchImpl: (async () =>
                new Response(JSON.stringify({ error: 'Limit' }), {
                    status: 400,
                    headers: { 'retry-after': '5' },
                })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toSatisfy((error: unknown) =>
            isPixivRateLimitError(error),
        )
        // 注入时钟下冷却落点应是 1_000_000 + 5000，而不是真实 Date.now()。
        expect(client.rateLimitRemainingMs()).toBe(5_000)
        expect(waits).toEqual([])
    })

    it('关注流命中 v2 端点', async () => {
        const urls: string[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                urls.push(String(input))
                return jsonResponse({ illusts: [], next_url: null })
            }) as typeof fetch,
        })
        await client.illustFollow(0, 30)
        expect(urls[0]).toContain('/v2/illust/follow?')
        expect(urls[0]).not.toContain('/v1/illust/follow')
    })

    it('重试耗尽后抛出', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            maxRetries: 1,
            fetchImpl: (async () => new Response('', { status: 503 })) as typeof fetch,
            sleep: async () => undefined,
        })
        await expect(client.illustDetail('1')).rejects.toThrow('HTTP 503')
    })

    it('请求间隔叠加随机抖动，不再均匀', async () => {
        const waits: number[] = []
        const randoms = [0, 0.5, 0.99]
        let index = 0
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 1_000,
            jitterMs: 1_000,
            maxRetries: 0,
            now: () => 0,
            random: () => randoms[index++ % randoms.length] ?? 0,
            sleep: async (ms: number) => {
                waits.push(ms)
            },
            fetchImpl: (async () => jsonResponse(detailPayload)) as typeof fetch,
        })

        await client.illustDetail('1')
        await client.illustDetail('1')
        await client.illustDetail('1')

        // 三次都从「上一次请求的时间」起算，因此等待分别落在基础间隔 + 抖动区间内。
        expect(waits).toHaveLength(3)
        expect(waits[0]).toBe(1_000)
        expect(waits[1]).toBe(1_500)
        expect(waits[2]).toBe(1_990)
    })

    it('请求头包含客户端时间与哈希', async () => {
        let headers: Record<string, string> = {}
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            now: () => 1_700_000_000_000,
            fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
                headers = (init?.headers ?? {}) as Record<string, string>
                return jsonResponse(detailPayload)
            }) as typeof fetch,
        })

        await client.illustDetail('123456')
        expect(headers['X-Client-Time']).toBe('2023-11-14T22:13:20+00:00')
        expect(headers['X-Client-Hash']).toMatch(/^[0-9a-f]{32}$/)
        expect(headers['App-Version']).toBeTruthy()
        expect(headers['App-OS']).toBe('Android')
        expect(headers.authorization).toBe('Bearer token')
    })

    it('401 时用续期令牌重放一次', async () => {
        const tokens: string[] = []
        let calls = 0
        const client = new PixivClient({
            accessToken: 'old-token',
            minIntervalMs: 0,
            onUnauthorized: async () => 'new-token',
            fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
                calls += 1
                const auth = (init?.headers as Record<string, string> | undefined)?.authorization
                tokens.push(auth ?? '')
                if (calls === 1) {
                    return new Response('', { status: 401 })
                }
                return jsonResponse(detailPayload)
            }) as typeof fetch,
        })

        const detail = await client.illustDetail('123456')
        expect(calls).toBe(2)
        expect(tokens).toEqual(['Bearer old-token', 'Bearer new-token'])
        expect(detail.id).toBe('123456')
    })

    it('收藏读写命中官方端点', async () => {
        const calls: { url: string; method: string; body?: string }[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
                calls.push({
                    url: String(input),
                    method: init?.method ?? 'GET',
                    body: typeof init?.body === 'string' ? init.body : undefined,
                })
                if (String(input).includes('/bookmark/detail')) {
                    return jsonResponse({
                        bookmark_detail: { bookmarked: true, restrict: 'private' },
                    })
                }
                return jsonResponse({})
            }) as typeof fetch,
        })

        await expect(client.bookmarkState('123456')).resolves.toEqual({
            bookmarked: true,
            restrict: 'private',
        })
        await client.setBookmark('123456', true, 'public')
        await client.setBookmark('123456', false)

        expect(calls[0]?.url).toContain('/v2/illust/bookmark/detail')
        expect(calls[1]?.url).toContain('/v2/illust/bookmark/add')
        expect(calls[1]?.method).toBe('POST')
        expect(calls[1]?.body).toBe('illust_id=123456&restrict=public')
        expect(calls[2]?.url).toContain('/v1/illust/bookmark/delete')
        expect(calls[2]?.body).toBe('illust_id=123456')
    })

    it('在线推荐流命中三个官方端点并解析列表', async () => {
        const urls: string[] = []
        const client = new PixivClient({
            accessToken: 'token',
            userId: '42',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                const url = String(input)
                urls.push(url)
                // 推荐与榜单带 next_url（有下一页），最新不带（不翻页）。
                return jsonResponse({
                    illusts: [detailPayload.illust],
                    ...(url.includes('/v1/illust/new') ? {} : { next_url: 'https://next' }),
                })
            }) as typeof fetch,
        })

        const recommended = await client.illustRecommended(0, 20)
        expect(urls[0]).toContain('/v1/illust/recommended?')
        expect(urls[0]).toContain('filter=for_android')
        expect(urls[0]).toContain('include_ranking_illusts=false')
        expect(urls[0]).toContain('user_id=42')
        expect(urls[0]).toContain('offset=0')
        expect(urls[0]).toContain('limit=20')
        expect(recommended.illusts.map((illust) => illust.id)).toEqual(['123456'])
        expect(recommended.nextOffset).toBe(20)

        const ranking = await client.illustRanking(30, 10)
        expect(urls[1]).toContain('/v1/illust/ranking?')
        expect(urls[1]).toContain('mode=day')
        expect(urls[1]).toContain('filter=for_android')
        expect(urls[1]).toContain('offset=30')
        expect(ranking.nextOffset).toBe(40)

        const latest = await client.illustNew(0, 30)
        expect(urls[2]).toContain('/v1/illust/new?')
        expect(urls[2]).toContain('content_type=illust')
        expect(latest.illusts).toHaveLength(1)
        // 没有 next_url 就不翻页。
        expect(latest.nextOffset).toBeNull()
    })

    it('相关作品命中 /v2/illust/related 并按 next_url 翻页', async () => {
        const urls: string[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                urls.push(String(input))
                return jsonResponse({ illusts: [detailPayload.illust], next_url: 'https://next' })
            }) as typeof fetch,
        })

        const page = await client.relatedIllusts('123456', 0, 12)
        expect(urls[0]).toContain('/v2/illust/related?')
        expect(urls[0]).toContain('illust_id=123456')
        expect(urls[0]).toContain('filter=for_android')
        expect(urls[0]).toContain('limit=12')
        expect(page.illusts.map((illust) => illust.id)).toEqual(['123456'])
        expect(page.nextOffset).toBe(12)
    })

    it('搜索联想去重截断，热门标签带译名', async () => {
        const urls: string[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                const url = String(input)
                urls.push(url)
                if (url.includes('/v2/search/autocomplete')) {
                    return jsonResponse({
                        search_auto_complete_keywords: [' 猫 ', '猫', '', '猫耳', 'ネコ'],
                    })
                }
                return jsonResponse({
                    trend_tags: [
                        { tag: '風景', translated_name: '风景' },
                        { tag: '   ' },
                        { tag: '猫' },
                    ],
                })
            }) as typeof fetch,
        })

        const words = await client.searchAutocomplete('猫')
        expect(urls[0]).toContain('/v2/search/autocomplete?')
        expect(urls[0]).toContain('merge_plain_keyword_results=true')
        expect(words).toEqual(['猫', '猫耳', 'ネコ'])

        const tags = await client.trendingTags()
        expect(urls[1]).toContain('/v1/trending-tags/illust?')
        expect(urls[1]).toContain('filter=for_android')
        expect(tags).toEqual([
            { tag: '風景', translatedName: '风景' },
            { tag: '猫', translatedName: '' },
        ])
    })

    it('搜索插画带 merge_plain_keyword_results；标签详情走网页接口并解析 pixpedia 图标', async () => {
        const requests: { url: string; init: RequestInit | undefined }[] = []
        const client = new PixivClient({
            accessToken: 'secret-token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input)
                requests.push({ url, init })
                if (url.includes('/v1/search/illust')) {
                    return jsonResponse({ illusts: [], next_url: null })
                }
                if (decodeURIComponent(url).includes('無図')) {
                    return jsonResponse({
                        error: false,
                        body: { tag: '無図', pixpedia: { tag: '無図' } },
                    })
                }
                if (decodeURIComponent(url).includes('外部')) {
                    return jsonResponse({
                        error: false,
                        body: {
                            tag: '外部',
                            pixpedia: { image: 'https://evil.example.com/icon.jpg' },
                        },
                    })
                }
                if (decodeURIComponent(url).includes('破損')) {
                    return jsonResponse({ error: true, message: '該当するタグがありません' })
                }
                return jsonResponse({
                    error: false,
                    body: {
                        tag: '女の子',
                        pixpedia: {
                            abstract: '女性の児童。',
                            image: 'https://i.pximg.net/c/540x540_70/img-master/img/icon.jpg',
                            id: 72114149,
                            yomigana: 'おんなのこ',
                        },
                    },
                })
            }) as typeof fetch,
        })

        await client.searchIllust({ word: '女の子' })
        expect(requests[0]?.url).toContain('/v1/search/illust?')
        expect(requests[0]?.url).toContain('merge_plain_keyword_results=true')

        const info = await client.tagDetail('女の子')
        const tagRequest = requests[1]
        expect(tagRequest?.url).toBe(
            `https://www.pixiv.net/ajax/search/tags/${encodeURIComponent('女の子')}`,
        )
        const headers = tagRequest?.init?.headers as Record<string, string>
        // 网页接口不携带 app-api 的 Bearer，使用浏览器 UA 与站内 Referer。
        expect(headers.authorization).toBeUndefined()
        expect(headers.Referer).toBe('https://www.pixiv.net/')
        expect(headers.Accept).toBe('application/json')
        expect(headers['User-Agent']).toContain('Mozilla/5.0')
        expect(info).toEqual({
            tag: '女の子',
            abstract: '女性の児童。',
            imageUrl: 'https://i.pximg.net/c/540x540_70/img-master/img/icon.jpg',
            illustId: '72114149',
            yomigana: 'おんなのこ',
        })

        // 标签没有百科配图：返回 null 而不是抛错。
        expect(await client.tagDetail('無図')).toMatchObject({ tag: '無図', imageUrl: null })
        // 非 Pixiv 图片域名的图标一律丢弃。
        expect(await client.tagDetail('外部')).toMatchObject({ imageUrl: null })
        // 上游报错按 UNAVAILABLE 抛出，由调用方保留本地值。
        await expect(client.tagDetail('破損')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
        await expect(client.tagDetail('   ')).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('评论、推荐画师、特辑与收藏标签解析上游结构', async () => {
        const urls: string[] = []
        // 收藏标签端点要求本人 user_id：客户端必须带上登录账号。
        const client = new PixivClient({
            accessToken: 'token',
            userId: '42',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input)
                urls.push(url)
                if (url.includes('/v3/illust/comments')) {
                    return jsonResponse({
                        comments: [
                            {
                                id: 11,
                                comment: '很好',
                                user: {
                                    id: '9',
                                    name: '评论者',
                                    profile_image_urls: { px_170x170: 'https://a' },
                                },
                                created_at: '2026-01-01T00:00:00+09:00',
                                has_replies: true,
                            },
                        ],
                        next_url: 'https://next',
                    })
                }
                if (url.includes('/v1/illust/comment/add')) {
                    expect(init?.method).toBe('POST')
                    return jsonResponse({ comment: { id: 12, created_at: '2026-01-02' } })
                }
                if (url.includes('/v1/user/recommended')) {
                    // 上游真实返回 user_previews（每个元素包一层 user）；只有搜索/相关画师返回 users。
                    return jsonResponse({
                        user_previews: [
                            {
                                user: {
                                    id: '7',
                                    name: '画师',
                                    account: 'p',
                                    profile_image_urls: { px_170x170: 'https://b' },
                                    is_followed: true,
                                },
                            },
                        ],
                        next_url: 'https://next',
                    })
                }
                if (url.includes('/v1/user/bookmark-tags/illust')) {
                    return jsonResponse({ bookmark_tags: [{ name: '風景', count: 3 }] })
                }
                return jsonResponse({
                    spotlight_articles: [
                        {
                            id: 3,
                            title: '特辑',
                            thumbnail: 'https://t',
                            article_url: 'https://article',
                            publish_date: '2026-01-01',
                        },
                    ],
                    next_url: 'https://next',
                })
            }) as typeof fetch,
        })

        const comments = await client.comments('123', 0, 10)
        expect(urls[0]).toContain('/v3/illust/comments?')
        expect(comments.comments[0]).toMatchObject({
            id: '11',
            content: '很好',
            userId: '9',
            userName: '评论者',
            hasReplies: true,
        })
        expect(comments.nextOffset).toBe(10)

        const added = await client.addComment('123', '新评论')
        expect(added).toEqual({ id: '12', created: '2026-01-02' })

        const users = await client.usersRecommended(0, 5)
        expect(users.users[0]).toMatchObject({
            userId: '7',
            userName: '画师',
            following: true,
        })
        expect(users.nextOffset).toBe(5)

        const tags = await client.bookmarkTags()
        expect(tags).toEqual([{ name: '風景', count: 3 }])
        // 缺少 user_id 时上游返回空列表，必须按本人账号与 restrict 查询。
        const tagsUrl = urls.find((url) => url.includes('/v1/user/bookmark-tags/illust')) ?? ''
        expect(tagsUrl).toContain('user_id=42')
        expect(tagsUrl).toContain('restrict=public')
        expect(tagsUrl).not.toContain('publicity=')

        const spots = await client.spotlight()
        expect(spots.items[0]).toMatchObject({
            id: '3',
            title: '特辑',
            articleUrl: 'https://article',
        })
    })

    it('未绑定用户 ID 时推荐请求不带 user_id', async () => {
        const urls: string[] = []
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                urls.push(String(input))
                return jsonResponse({ illusts: [] })
            }) as typeof fetch,
        })

        await client.illustRecommended()
        expect(urls[0]).not.toContain('user_id=')
    })
})

describe('Pixiv 凭据', () => {
    let dataDir: string | undefined

    afterEach(() => {
        if (dataDir) {
            rmSync(dataDir, { recursive: true, force: true })
            dataDir = undefined
        }
    })

    it('交换刷新令牌并保存状态', async () => {
        const credentials = await exchangeRefreshToken('refresh-token', (async () =>
            jsonResponse({
                response: {
                    access_token: 'access-token',
                    refresh_token: 'new-refresh-token',
                    expires_in: 3600,
                },
            })) as typeof fetch)
        expect(credentials).toMatchObject({
            accessToken: 'access-token',
            refreshToken: 'new-refresh-token',
            lastSyncAt: null,
        })

        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-'))
        savePixivCredentials(dataDir, credentials)
        expect(readPixivCredentials(dataDir)).toMatchObject({
            accessToken: 'access-token',
            refreshToken: 'new-refresh-token',
        })
        expect(readPixivStatus(dataDir).configured).toBe(true)

        clearPixivCredentials(dataDir)
        expect(readPixivCredentials(dataDir)).toBeNull()
        expect(readPixivStatus(dataDir).configured).toBe(false)
    })

    it('登录响应不是 JSON 时按 UNAVAILABLE 处理', async () => {
        await expect(
            exchangeRefreshToken(
                'refresh-token',
                (async () =>
                    new Response('<html>blocked</html>', {
                        status: 200,
                    })) as unknown as typeof fetch,
            ),
        ).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('登录响应是数组时按 UNAVAILABLE 处理', async () => {
        await expect(
            exchangeRefreshToken('refresh-token', (async () => jsonResponse([])) as typeof fetch),
        ).rejects.toMatchObject({
            code: 'UNAVAILABLE',
        })
    })

    it('系统安全存储不可用时令牌写进独立的明文文件', () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-'))
        const previous = process.env['PX_CREDENTIAL_KEY']
        delete process.env['PX_CREDENTIAL_KEY']
        try {
            savePixivCredentials(dataDir, {
                refreshToken: 'refresh-token',
                accessToken: 'access-token',
                accessTokenExpiresAt: Date.now() + 3600_000,
                lastSyncAt: null,
            })

            const path = pixivCredentialsFile(dataDir)
            expect(existsSync(path)).toBe(true)
            expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
                refreshToken: 'refresh-token',
            })
            expect(readPixivCredentials(dataDir)).toMatchObject({ refreshToken: 'refresh-token' })
            expect(readPixivStatus(dataDir).credentialStorage).toBe('plaintext')

            clearPixivCredentials(dataDir)
            expect(readPixivCredentials(dataDir)).toBeNull()
        } finally {
            if (previous !== undefined) {
                process.env['PX_CREDENTIAL_KEY'] = previous
            }
        }
    })

    it('有系统密钥时写密文，磁盘上不出现令牌', () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-'))
        const previous = process.env['PX_CREDENTIAL_KEY']
        process.env['PX_CREDENTIAL_KEY'] = Buffer.alloc(32, 7).toString('base64')
        try {
            savePixivCredentials(dataDir, {
                refreshToken: 'refresh-token',
                accessToken: 'access-token',
                accessTokenExpiresAt: Date.now() + 3600_000,
                lastSyncAt: null,
            })

            const raw = readFileSync(pixivCredentialsFile(dataDir), 'utf8')
            expect(raw).toContain('"v": 2')
            expect(raw).not.toContain('refresh-token')
            expect(readPixivCredentials(dataDir)?.refreshToken).toBe('refresh-token')
            expect(readPixivStatus(dataDir).credentialStorage).toBe('encrypted')
        } finally {
            if (previous === undefined) {
                delete process.env['PX_CREDENTIAL_KEY']
            } else {
                process.env['PX_CREDENTIAL_KEY'] = previous
            }
        }
    })

    it('覆盖写入不留下临时文件，原文件始终保持完整', () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-'))
        const previous = process.env['PX_CREDENTIAL_KEY']
        delete process.env['PX_CREDENTIAL_KEY']
        try {
            const path = pixivCredentialsFile(dataDir)
            savePixivCredentials(dataDir, {
                refreshToken: 'first-refresh',
                accessToken: 'first-access',
                accessTokenExpiresAt: Date.now() + 3600_000,
                lastSyncAt: null,
            })
            // 连续覆盖：模拟刷新令牌轮换，任意时刻磁盘上只有一份完整文件。
            savePixivCredentials(dataDir, {
                refreshToken: 'second-refresh',
                accessToken: 'second-access',
                accessTokenExpiresAt: Date.now() + 3600_000,
                lastSyncAt: null,
            })
            const leftovers = readdirSync(dirname(path)).filter((name) => name.endsWith('.tmp'))
            expect(leftovers).toEqual([])
            expect(readPixivCredentials(dataDir)).toMatchObject({
                refreshToken: 'second-refresh',
            })
        } finally {
            if (previous !== undefined) {
                process.env['PX_CREDENTIAL_KEY'] = previous
            }
        }
    })

    it('并发强制续期只换发一次刷新令牌', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-'))
        const previous = process.env['PX_CREDENTIAL_KEY']
        delete process.env['PX_CREDENTIAL_KEY']
        try {
            savePixivCredentials(dataDir, {
                refreshToken: 'refresh-1',
                accessToken: 'access-1',
                accessTokenExpiresAt: Date.now() + 3600_000,
                lastSyncAt: null,
                userId: '42',
                userName: '账号',
            })
            let calls = 0
            const fetchImpl = (async () => {
                calls += 1
                await new Promise((resolveWait) => setTimeout(resolveWait, 20))
                return jsonResponse({
                    response: {
                        access_token: 'access-2',
                        refresh_token: 'refresh-2',
                        expires_in: 3600,
                    },
                })
            }) as typeof fetch
            const results = await Promise.all(
                Array.from({ length: 5 }, () =>
                    ensurePixivCredentials(dataDir as string, {
                        forceRefresh: true,
                        fetchImpl,
                    }),
                ),
            )
            // Pixiv 每换发一次就作废旧令牌：五路并发必须收敛到同一次请求。
            expect(calls).toBe(1)
            expect(new Set(results.map((item) => item.accessToken))).toEqual(new Set(['access-2']))
            expect(readPixivCredentials(dataDir)?.refreshToken).toBe('refresh-2')
        } finally {
            if (previous !== undefined) {
                process.env['PX_CREDENTIAL_KEY'] = previous
            }
        }
    })

    it('无效刷新令牌返回 BAD_REQUEST', async () => {
        await expect(
            exchangeRefreshToken(
                'bad-token',
                (async () => new Response('', { status: 400 })) as typeof fetch,
            ),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('解析账号信息并携带客户端请求头', async () => {
        let headers: Record<string, string> = {}
        let body = ''
        const credentials = await exchangeRefreshToken(
            'refresh-token',
            (async (_input: string | URL | Request, init?: RequestInit) => {
                headers = (init?.headers ?? {}) as Record<string, string>
                body = typeof init?.body === 'string' ? init.body : ''
                return jsonResponse({
                    response: {
                        access_token: 'access-token',
                        refresh_token: 'new-refresh-token',
                        expires_in: 3600,
                        user: { id: '42', name: '画师' },
                    },
                })
            }) as typeof fetch,
            1_700_000_000_000,
        )

        expect(credentials.userId).toBe('42')
        expect(credentials.userName).toBe('画师')
        expect(credentials.accessTokenExpiresAt).toBe(1_700_000_000_000 + 3600_000)
        expect(headers['X-Client-Hash']).toMatch(/^[0-9a-f]{32}$/)
        expect(headers['App-OS-Version']).toBeTruthy()
        expect(body).toContain('include_policy=true')
        expect(body).toContain('grant_type=refresh_token')
    })

    it('数字型 user.id 也会落成作者 ID', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async () =>
                jsonResponse({
                    illust: {
                        id: '98765',
                        title: '作品',
                        user: { id: 1234567, name: '画师' },
                        page_count: 1,
                        image_urls: { original: 'https://img/1.jpg' },
                        tags: [],
                    },
                })) as typeof fetch,
        })
        const detail = await client.illustDetail('98765')
        expect(detail.userId).toBe('1234567')
    })
})

describe('Pixiv 客户端登录态分类', () => {
    it('429 重试耗尽抛 RATE_LIMITED，不误判成未登录', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            maxRetries: 0,
            sleep: async () => undefined,
            fetchImpl: (async () =>
                new Response('', { status: 429, headers: { 'retry-after': '1' } })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    })

    it('可恢复网络失败抛 UNAVAILABLE，不误判成未登录', async () => {
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            maxRetries: 0,
            fetchImpl: (async () => {
                throw new TypeError('fetch failed')
            }) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('401 续期时网络失败保持 UNAVAILABLE，不提示重新登录', async () => {
        const client = new PixivClient({
            accessToken: 'old-token',
            minIntervalMs: 0,
            onUnauthorized: async () => {
                throw new AppError('UNAVAILABLE', '无法连接 Pixiv 登录服务')
            },
            fetchImpl: (async () => new Response('', { status: 401 })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('401 续期发现刷新令牌失效才抛 UNAUTHORIZED', async () => {
        const client = new PixivClient({
            accessToken: 'old-token',
            minIntervalMs: 0,
            onUnauthorized: async () => {
                throw new AppError('BAD_REQUEST', '刷新令牌无效或已过期')
            },
            fetchImpl: (async () => new Response('', { status: 401 })) as typeof fetch,
        })
        await expect(client.illustDetail('1')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    })
})
