/**
 * Pixiv 在线作品：上游映射、资料库收藏标记与 offset 游标。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import type {
    PixivIllustDetail,
    PixivIllustListPage,
} from '../../../../src/main/engine/pixiv/client.ts'
import {
    listAuthorWorksOnline,
    listFeedOnline,
    listRelatedWorksOnline,
    listTagWorksOnline,
    searchWorksOnline,
} from '../../../../src/main/engine/pixiv/online.ts'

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
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-online-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    return db
}

/**
 * 构造上游插画详情。
 *
 * @param id 插画 ID
 * @param isUgoira 是否动图
 * @param xRestrict 分级：0 全年龄 / 1 R-18 / 2 R-18G
 * @returns 插画详情
 */
function makeIllust(id: string, isUgoira = false, xRestrict?: 0 | 1 | 2): PixivIllustDetail {
    return {
        id,
        title: `作品 ${id}`,
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount: 2,
        urls: [`https://img/${id}_p0.jpg`, `https://img/${id}_p1.jpg`],
        thumbUrl: `https://img/${id}_sq.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira,
        ...(xRestrict === undefined ? {} : { xRestrict }),
    }
}

describe('Pixiv 在线作品', () => {
    it('默认按 xRestrict 过滤 R-18 / R-18G，allowR18 为 true 时保留', async () => {
        const db = createFixture()
        const client = {
            async searchIllust(): Promise<PixivIllustListPage> {
                return {
                    illusts: [
                        makeIllust('401'),
                        makeIllust('402', false, 1),
                        makeIllust('403', false, 2),
                    ],
                    nextOffset: 60,
                }
            },
        }

        const safe = await searchWorksOnline({
            database: db,
            client: client as never,
            word: '分级筛选',
            sort: 'new',
            limit: 3,
        })
        expect(safe.items.map((item) => item.illustId)).toEqual(['401'])
        expect(safe.items[0]?.xRestrict).toBe(0)
        // 过滤只裁当前页条目，游标仍按上游偏移推进。
        expect(safe.nextCursor).toBe('60')

        const all = await searchWorksOnline({
            database: db,
            client: client as never,
            word: '分级筛选',
            sort: 'new',
            limit: 3,
            allowR18: true,
        })
        expect(all.items.map((item) => item.illustId)).toEqual(['401', '402', '403'])
        expect(all.items.map((item) => item.xRestrict)).toEqual([0, 1, 2])
    })

    it('相关作品按 offset 分页并沿用分级过滤', async () => {
        const db = createFixture()
        const calls: [string, number, number][] = []
        const client = {
            async relatedIllusts(
                illustId: string,
                offset = 0,
                limit = 30,
            ): Promise<PixivIllustListPage> {
                calls.push([illustId, offset, limit])
                return {
                    illusts: [makeIllust('801'), makeIllust('802', false, 1)],
                    nextOffset: 12,
                }
            },
        }

        const all = await listRelatedWorksOnline({
            database: db,
            client: client as never,
            illustId: '801',
            limit: 2,
            allowR18: true,
        })
        expect(calls).toEqual([['801', 0, 2]])
        expect(all.items.map((item) => item.illustId)).toEqual(['801', '802'])
        expect(all.nextCursor).toBe('12')

        const safe = await listRelatedWorksOnline({
            database: db,
            client: client as never,
            illustId: '801',
            limit: 2,
        })
        expect(safe.items.map((item) => item.illustId)).toEqual(['801'])
    })

    it('搜索按排序映射上游参数，并标记资料库已有作品', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at)
             VALUES ('302', '已收藏', '画师', 2, 1000)`,
        ).run()

        const calls: { word: string; offset?: number; limit?: number; order?: string }[] = []
        const client = {
            async searchIllust(options: {
                word: string
                offset?: number
                limit?: number
                order?: 'date_desc' | 'popular_desc'
            }): Promise<PixivIllustListPage> {
                calls.push(options)
                return { illusts: [makeIllust('301'), makeIllust('302')], nextOffset: 30 }
            },
        }

        const byNew = await searchWorksOnline({
            database: db,
            client: client as never,
            word: '風景',
            sort: 'new',
            limit: 2,
        })
        expect(calls[0]).toEqual({
            word: '風景',
            offset: 0,
            limit: 2,
            order: 'date_desc',
            searchTarget: 'partial_match_for_tags',
        })
        expect(byNew.nextCursor).toBe('30')
        expect(byNew.items.map((item) => item.bookmarked)).toEqual([false, true])

        await searchWorksOnline({
            database: db,
            client: client as never,
            word: '風景',
            sort: 'popular',
            limit: 2,
        })
        expect(calls[1]?.order).toBe('popular_desc')

        // 相关度就是上游不带 sort 的默认顺序。
        await searchWorksOnline({
            database: db,
            client: client as never,
            word: '風景',
            sort: 'related',
            limit: 2,
        })
        expect(calls[2]?.order).toBeUndefined()

        await expect(
            searchWorksOnline({
                database: db,
                client: client as never,
                word: '風景',
                sort: 'new',
                limit: 2,
                cursor: 'x',
            }),
        ).rejects.toBeInstanceOf(AppError)
    })

    it('作者作品映射成在线条目，资料库已有的作品标记 bookmarked', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at)
             VALUES ('202', '已收藏', '画师', 2, 1000)`,
        ).run()

        const calls: Array<[string, number, number]> = []
        const client = {
            async userIllusts(
                userId: string,
                offset = 0,
                limit = 30,
            ): Promise<PixivIllustListPage> {
                calls.push([userId, offset, limit])
                return {
                    illusts: [makeIllust('201'), makeIllust('202', true)],
                    nextOffset: offset + limit,
                }
            },
            async searchIllust(): Promise<PixivIllustListPage> {
                throw new Error('不应调用搜索')
            },
        }

        const page = await listAuthorWorksOnline({
            database: db,
            client: client as never,
            userId: '77',
            limit: 2,
        })
        expect(calls).toEqual([['77', 0, 2]])
        expect(page.nextCursor).toBe('2')
        expect(page.items.map((item) => item.illustId)).toEqual(['201', '202'])
        expect(page.items[0]).toMatchObject({
            title: '作品 201',
            userId: '77',
            pageCount: 2,
            thumbUrl: 'https://img/201_sq.jpg',
            isUgoira: false,
            bookmarked: false,
        })
        expect(page.items[1]).toMatchObject({ isUgoira: true, bookmarked: true })
    })

    it('仅本地作者键拒绝在线作品请求，不发上游请求', async () => {
        const db = createFixture()
        let calls = 0
        const client = {
            async userIllusts(): Promise<PixivIllustListPage> {
                calls += 1
                return { illusts: [], nextOffset: null }
            },
            async searchIllust(): Promise<PixivIllustListPage> {
                throw new Error('不应调用搜索')
            },
        }

        await expect(
            listAuthorWorksOnline({
                database: db,
                client: client as never,
                userId: 'name:画师',
                limit: 10,
            }),
        ).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: '该作者缺少 Pixiv 作者 ID，只能查看本地作品',
        })
        expect(calls).toBe(0)
    })

    it('标签作品走搜索接口，并把游标解析成上游 offset', async () => {
        const db = createFixture()
        const words: Array<[string, number, number]> = []
        const client = {
            async userIllusts(): Promise<PixivIllustListPage> {
                throw new Error('不应调用作者作品')
            },
            async searchIllust(options: {
                word: string
                offset?: number
                limit?: number
            }): Promise<PixivIllustListPage> {
                words.push([options.word, options.offset ?? 0, options.limit ?? 30])
                return { illusts: [makeIllust('301')], nextOffset: null }
            },
        }

        const page = await listTagWorksOnline({
            database: db,
            client: client as never,
            tag: '風景',
            limit: 5,
            cursor: '10',
        })
        expect(words).toEqual([['風景', 10, 5]])
        expect(page.nextCursor).toBeNull()
        expect(page.items).toHaveLength(1)

        await expect(
            listTagWorksOnline({
                database: db,
                client: client as never,
                tag: '風景',
                limit: 5,
                cursor: '坏游标',
            }),
        ).rejects.toBeInstanceOf(AppError)
    })

    it('推荐流按 offset 游标映射成在线作品，并标记资料库已有作品', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, updated_at)
             VALUES ('402', '已收藏', '画师', '77', 2, 1000)`,
        ).run()

        const calls: Array<[number, number]> = []
        const client = {
            async illustRecommended(offset = 0, limit = 30): Promise<PixivIllustListPage> {
                calls.push([offset, limit])
                return {
                    illusts: [makeIllust('401'), makeIllust('402', true)],
                    nextOffset: offset + limit,
                }
            },
        }

        const page = await listFeedOnline({
            database: db,
            client: client as never,
            kind: 'recommend',
            limit: 2,
            cursor: '4',
        })
        expect(calls).toEqual([[4, 2]])
        expect(page.nextCursor).toBe('6')
        expect(page.items.map((item) => item.illustId)).toEqual(['401', '402'])
        expect(page.items[0]).toMatchObject({
            title: '作品 401',
            userId: '77',
            thumbUrl: 'https://img/401_sq.jpg',
            tags: ['風景'],
            translatedTags: ['风景'],
            bookmarked: false,
        })
        expect(page.items[1]).toMatchObject({ isUgoira: true, bookmarked: true })
    })

    it('关注流走关注接口，并把首图尺寸映射给瀑布流', async () => {
        const db = createFixture()
        const calls: Array<[number, number]> = []
        const client = {
            async illustFollow(offset = 0, limit = 30): Promise<PixivIllustListPage> {
                calls.push([offset, limit])
                return {
                    illusts: [{ ...makeIllust('801'), width: 1200, height: 1600 }],
                    nextOffset: null,
                }
            },
        }

        const page = await listFeedOnline({
            database: db,
            client: client as never,
            kind: 'follow',
            limit: 10,
        })
        expect(calls).toEqual([[0, 10]])
        expect(page.items[0]).toMatchObject({ illustId: '801', width: 1200, height: 1600 })
    })

    it('排行榜走榜单接口且默认日榜，上游没有下一页时游标为 null', async () => {
        const db = createFixture()
        const calls: Array<[number, number, string]> = []
        const client = {
            async illustRanking(
                offset = 0,
                limit = 30,
                mode = 'day',
            ): Promise<PixivIllustListPage> {
                calls.push([offset, limit, mode])
                return { illusts: [makeIllust('501')], nextOffset: null }
            },
        }

        const page = await listFeedOnline({
            database: db,
            client: client as never,
            kind: 'ranking',
            limit: 10,
        })
        expect(calls).toEqual([[0, 10, 'day']])
        expect(page.items.map((item) => item.illustId)).toEqual(['501'])
        expect(page.nextCursor).toBeNull()
    })

    it('排行榜模式与日期透传上游，搜索对象映射为 search_target', async () => {
        const db = createFixture()
        const rankingCalls: { mode: string; date?: string }[] = []
        const searchCalls: { order?: string; target?: string }[] = []
        const client = {
            async illustRanking(
                _offset = 0,
                _limit = 30,
                mode = 'day',
                date?: string,
            ): Promise<PixivIllustListPage> {
                rankingCalls.push({ mode, ...(date === undefined ? {} : { date }) })
                return { illusts: [makeIllust('901')], nextOffset: null }
            },
            async searchIllust(options: {
                order?: string
                searchTarget?: string
            }): Promise<PixivIllustListPage> {
                searchCalls.push({ order: options.order, target: options.searchTarget })
                return { illusts: [makeIllust('902')], nextOffset: null }
            },
        }

        await listFeedOnline({
            database: db,
            client: client as never,
            kind: 'ranking',
            limit: 30,
            mode: 'week_rookie',
            date: '2026-12-01',
        })
        expect(rankingCalls[0]).toEqual({ mode: 'week_rookie', date: '2026-12-01' })

        await searchWorksOnline({
            database: db,
            client: client as never,
            word: '目标映射',
            sort: 'popular_male',
            target: 'title_and_caption',
            limit: 10,
        })
        expect(searchCalls[0]).toEqual({ order: 'popular_male_desc', target: 'title_and_caption' })
    })

    it('最新流走最新接口，首屏不带游标', async () => {
        const db = createFixture()
        const calls: Array<[number, number]> = []
        const client = {
            async illustNew(offset = 0, limit = 30): Promise<PixivIllustListPage> {
                calls.push([offset, limit])
                return { illusts: [makeIllust('601'), makeIllust('602')], nextOffset: null }
            },
        }

        const page = await listFeedOnline({
            database: db,
            client: client as never,
            kind: 'new',
            limit: 30,
        })
        expect(calls).toEqual([[0, 30]])
        expect(page.items).toHaveLength(2)
        expect(page.nextCursor).toBeNull()
    })

    it('推荐流客户端报未登录时原样抛出，不吞成空列表', async () => {
        const db = createFixture()
        const client = {
            async illustRecommended(): Promise<PixivIllustListPage> {
                throw new AppError('UNAVAILABLE', '请先登录 Pixiv')
            },
        }

        await expect(
            listFeedOnline({ database: db, client: client as never, kind: 'recommend', limit: 30 }),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE', message: '请先登录 Pixiv' })
    })

    it('推荐流游标非法时拒绝请求，不发上游请求', async () => {
        const db = createFixture()
        let calls = 0
        const client = {
            async illustRecommended(): Promise<PixivIllustListPage> {
                calls += 1
                return { illusts: [], nextOffset: null }
            },
        }

        await expect(
            listFeedOnline({
                database: db,
                client: client as never,
                kind: 'recommend',
                limit: 30,
                cursor: '-1',
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        expect(calls).toBe(0)
    })
})
