import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError, type PixivWorksQuery } from '../../../../src/renderer/contracts/index.ts'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { openSqliteDatabase } from '../../../../src/main/data/database/sqlite.ts'
import {
    pixivDatabaseSchemaSql,
    pixivDatabaseSchemaVersion,
} from '../../../../src/main/data/database/pixiv-schema.ts'
import {
    listPixivAuthors,
    listPixivTags,
    listPixivWorks,
    readPixivOverview,
    readPixivSyncCounts,
    readPixivTagIcons,
    readPixivWorkDetail,
} from '../../../../src/main/domain/pixiv/works.ts'
import { bindLocalMatchCore } from '../../../../src/main/domain/pixiv/local-match.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import {
    fixedInPlaceholders,
    paddedIdChunks,
    PIXIV_ID_CHUNK_SIZE,
} from '../../../../src/main/domain/pixiv/sql-chunk.ts'

/** 种入的作品数：足够覆盖多块固定分块与多种筛选组合。 */
const WORK_COUNT = 320
/** 可见（x_restrict = 0）的作品数。 */
const VISIBLE_COUNT = WORK_COUNT - WORK_COUNT / 16

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/** 记录一次语句执行。 */
interface RecordedCall {
    readonly sql: string
    readonly args: readonly unknown[]
}

/** 包装后的测试数据库：可查询真实执行过的 SQL 与绑定参数。 */
interface InstrumentedDatabase {
    readonly database: AppDatabase
    readonly calls: RecordedCall[]
}

/**
 * 包装数据库，记录每条真正执行（all/get/run）的 SQL 与参数。
 *
 * @param database 原始数据库
 * @returns 包装数据库与调用记录
 */
function instrument(database: AppDatabase): InstrumentedDatabase {
    const calls: RecordedCall[] = []
    const wrapped: AppDatabase = {
        handle: database.handle,
        path: database.path,
        schemaApplied: database.schemaApplied,
        transaction: database.transaction,
        close: database.close,
        prepare: (sql) => {
            const statement = database.prepare(sql)
            return new Proxy(statement, {
                get(target, property) {
                    const value = Reflect.get(target, property, target) as unknown
                    if (typeof value !== 'function') {
                        return value
                    }
                    if (
                        property === 'all' ||
                        property === 'get' ||
                        property === 'run' ||
                        property === 'iterate'
                    ) {
                        return (...args: unknown[]) => {
                            calls.push({ sql, args })
                            return (value as (...inner: unknown[]) => unknown).apply(target, args)
                        }
                    }
                    return value.bind(target)
                },
            })
        },
    }
    return { database: wrapped, calls }
}

/** 测试夹具：资料库连接与核心连接。 */
interface Fixture {
    readonly pixiv: AppDatabase
    readonly core: AppDatabase
    readonly dir: string
}

/**
 * 建一个带 320 件合成作品、3 个标签与 12 位作者的资料库。
 *
 * @returns 测试夹具
 */
function createFixture(): Fixture {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-works-'))
    dirs.push(dir)
    const core = openAppDatabase(join(dir, 'app.db'))
    databases.push(core)
    const pixiv = openSqliteDatabase(join(dir, 'pixiv.db'), {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
        foreignKeys: false,
    })
    databases.push(pixiv)
    bindLocalMatchCore(pixiv, core)
    pixiv.transaction(() => {
        const insertWork = pixiv.prepare(
            `INSERT INTO main.pixiv_illusts (
                illust_id, title, user_name, page_count, thumb_url, updated_at, user_id,
                fetched_at, status, illust_type, x_restrict, sanity_level, stats_json,
                description, series_id, series_title, series_order, origin, has_local_ever
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ok', 'illust', ?, 1, ?, '', ?, ?, ?, 'local', ?)`,
        )
        for (let index = 0; index < WORK_COUNT; index += 1) {
            const illustId = String(1000 + index)
            const series = index % 8 === 0
            insertWork.run(
                illustId,
                `作品-${String(index).padStart(3, '0')}`,
                `作者-${String(index % 4)}`,
                1 + (index % 5),
                `https://i.pximg.net/img/${illustId}_p0_master1200.jpg`,
                index,
                index % 10 === 0 ? null : String(100 + (index % 4)),
                index,
                index % 16 === 0 ? 1 : 0,
                JSON.stringify({ views: index, bookmarks: 1, comments: 0 }),
                series ? 'S1' : null,
                series ? '系列一' : null,
                series ? index : null,
                index % 3 === 0 ? 1 : 0,
            )
        }
        pixiv.handle.exec(`
            INSERT INTO main.pixiv_tags (pixiv_tag_id, tag, translated_name) VALUES
                (1, 'tag-one', '标签一'), (2, 'tag-two', ''), (3, 'rare', '稀有');
            INSERT INTO main.pixiv_authors (user_id, user_name) VALUES
                ('100', '作者-0'), ('101', '作者-1');
        `)
        const insertLink = pixiv.prepare(
            'INSERT INTO main.pixiv_illust_tags (illust_id, position, pixiv_tag_id) VALUES (?, ?, ?)',
        )
        for (let index = 0; index < WORK_COUNT; index += 1) {
            const illustId = String(1000 + index)
            insertLink.run(illustId, 0, 1)
            if (index % 2 === 0) {
                insertLink.run(illustId, 1, 2)
            }
            if (index % 50 === 0) {
                insertLink.run(illustId, index % 2 === 0 ? 2 : 1, 3)
            }
        }
    })
    return { pixiv, core, dir }
}

/**
 * 读取查询计划文本。
 *
 * @param database 底层数据库
 * @param sql 查询语句
 * @param args 绑定参数
 * @returns 计划文本（各行用 | 连接）
 */
function queryPlan(database: AppDatabase, sql: string, args: readonly unknown[]): string {
    return (
        database.handle.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as {
            detail?: string
        }[]
    )
        .map((row) => String(row.detail ?? ''))
        .join(' | ')
}

/**
 * 以完整默认排序执行作品列表查询。
 *
 * @param database 应用数据库
 * @param query 覆盖字段
 * @param allowR18 是否允许 R-18 作品
 * @returns 作品分页
 */
function listWorks(database: AppDatabase, query: WorksQueryInput, allowR18 = false) {
    return listPixivWorks(database, worksQuery(query), { allowR18 })
}

/** 作品查询入参：除 limit 外全部可选，默认按最近抓取倒序。 */
type WorksQueryInput = Partial<Omit<PixivWorksQuery, 'sort' | 'direction'>> & {
    readonly sort?: PixivWorksQuery['sort']
    readonly direction?: PixivWorksQuery['direction']
}

/**
 * 补齐必填的排序字段，得到完整的作品查询。
 *
 * @param overrides 覆盖字段
 * @returns 完整查询
 */
function worksQuery(overrides: WorksQueryInput = {}): PixivWorksQuery {
    return { limit: 60, sort: 'updated', direction: 'desc', ...overrides }
}

describe('Pixiv 作品 SQL 热路径', () => {
    it('固定分块：每块长度与占位符个数恒定，不随尾块变化', () => {
        expect(fixedInPlaceholders().split(',').length).toBe(PIXIV_ID_CHUNK_SIZE)
        expect(paddedIdChunks([])).toEqual([])
        const single = paddedIdChunks(['1'])
        expect(single).toHaveLength(1)
        expect(single[0]).toHaveLength(PIXIV_ID_CHUNK_SIZE)
        expect(single[0]?.[0]).toBe('1')
        const multi = paddedIdChunks(Array.from({ length: 201 }, (_value, index) => String(index)))
        expect(multi).toHaveLength(2)
        expect(multi.every((chunk) => chunk.length === PIXIV_ID_CHUNK_SIZE)).toBe(true)
        expect(multi[1]?.[1]).not.toBe('1')
    })

    it('列表/筛选/排序走条件索引，不建临时排序 B 树', () => {
        const fixture = createFixture()
        const { database, calls } = instrument(fixture.pixiv)
        bindLocalMatchCore(database, fixture.core)
        const planOf = (query: WorksQueryInput, allowR18 = false): string => {
            calls.length = 0
            listWorks(database, query, allowR18)
            const pageCall = calls.find((call) => call.sql.includes('ORDER BY w.'))
            if (!pageCall) {
                throw new Error('未捕获到列表查询')
            }
            return queryPlan(fixture.pixiv, pageCall.sql, pageCall.args)
        }

        const defaultPlan = planOf({ limit: 10 })
        expect(defaultPlan).toContain('pixiv_illusts_visible_fetched_idx')
        expect(defaultPlan).not.toContain('TEMP B-TREE')

        const titlePlan = planOf({ limit: 10, sort: 'title', direction: 'desc' })
        expect(titlePlan).toContain('pixiv_illusts_visible_title_idx')
        expect(titlePlan).not.toContain('TEMP B-TREE')

        const r18TitlePlan = planOf({ limit: 10, sort: 'title', direction: 'asc' }, true)
        expect(r18TitlePlan).toContain('pixiv_illusts_title_idx')
        expect(r18TitlePlan).not.toContain('TEMP B-TREE')

        const pagesPlan = planOf({ limit: 10, sort: 'pages', direction: 'desc' })
        expect(pagesPlan).toContain('pixiv_illusts_visible_pages_idx')
        expect(pagesPlan).not.toContain('TEMP B-TREE')

        const authorPlan = planOf({ limit: 10, authorId: '101' })
        expect(authorPlan).toContain('pixiv_illusts_user_fetched_idx')
        expect(authorPlan).not.toContain('TEMP B-TREE')

        const seriesPlan = planOf({ limit: 10, seriesId: 'S1' })
        expect(seriesPlan).toContain('pixiv_illusts_series_fetched_idx')
        expect(seriesPlan).not.toContain('TEMP B-TREE')

        const localPlan = planOf({ limit: 10, localOnly: true })
        expect(localPlan).toContain('pixiv_illusts_local_fetched_idx')
        expect(localPlan).not.toContain('TEMP B-TREE')

        calls.length = 0
        listWorks(database, { limit: 10, tag: 'tag-one' })
        const tagPageCall = calls.find((call) => call.sql.includes('ORDER BY w.'))
        const tagPlan = queryPlan(fixture.pixiv, tagPageCall?.sql ?? '', tagPageCall?.args ?? [])
        expect(tagPlan).toContain('pixiv_illust_tags_lookup_idx')
        expect(tagPlan).not.toContain('TEMP B-TREE')
    })

    it('列表分页、筛选与排序结果保持原有契约', () => {
        const fixture = createFixture()
        const { database } = instrument(fixture.pixiv)
        bindLocalMatchCore(database, fixture.core)

        const firstPage = listWorks(database, { limit: 10 })
        expect(firstPage.total).toBe(VISIBLE_COUNT)
        expect(firstPage.items).toHaveLength(10)
        expect(firstPage.nextCursor).not.toBeNull()
        expect(firstPage.items[0]).toMatchObject({
            illustId: '1319',
            title: '作品-319',
            tags: ['tag-one'],
            translatedTags: ['标签一'],
            stats: { views: 319, bookmarks: 1, comments: 0 },
        })
        expect(firstPage.items[0]?.firstLocal).toBeUndefined()

        const secondPage = listWorks(database, {
            limit: 10,
            cursor: firstPage.nextCursor ?? undefined,
        })
        expect(secondPage.total).toBe(VISIBLE_COUNT)
        expect(secondPage.items).toHaveLength(10)
        const firstIds = new Set(firstPage.items.map((item) => item.illustId))
        expect(secondPage.items.some((item) => firstIds.has(item.illustId))).toBe(false)

        const withR18 = listWorks(database, { limit: 10 }, true)
        expect(withR18.total).toBe(WORK_COUNT)

        const localOnly = listWorks(database, { limit: 5, localOnly: true })
        const expectedLocalVisible = Array.from(
            { length: WORK_COUNT },
            (_v, index) => index,
        ).filter((index) => index % 3 === 0 && index % 16 !== 0).length
        expect(localOnly.total).toBe(expectedLocalVisible)
        expect(localOnly.items.length).toBeGreaterThan(0)

        const rare = listWorks(database, { limit: 20, tag: 'rare' })
        // index % 50 === 0 且可见（非 16 的倍数）：50/100/150/200/250/300，共 6 件（0 与 16 倍数的 0 被隐藏）。
        expect(rare.total).toBe(6)
        expect(rare.items.every((item) => item.tags.includes('rare'))).toBe(true)

        const rareWithR18 = listWorks(database, { limit: 20, tag: 'rare' }, true)
        expect(rareWithR18.total).toBe(7)

        const missingTag = listWorks(database, { limit: 20, tag: '不存在的标签' })
        expect(missingTag).toEqual({ items: [], nextCursor: null, total: 0 })

        const searched = listWorks(database, { limit: 20, search: '作品-319' })
        expect(searched.total).toBe(1)
        expect(searched.items[0]?.illustId).toBe('1319')

        const byAuthor = listWorks(database, { limit: 200, authorId: '101' })
        expect(byAuthor.items.every((item) => item.userId === '101')).toBe(true)
        expect(byAuthor.total).toBe(byAuthor.items.length)

        const legacyAuthor = listWorks(database, { limit: 200, authorId: 'name:作者-0' })
        expect(legacyAuthor.total).toBeGreaterThan(0)
        expect(legacyAuthor.items.every((item) => item.userId === null)).toBe(true)
        expect(legacyAuthor.items.every((item) => item.userName === '作者-0')).toBe(true)

        const bySeries = listWorks(database, { limit: 200, seriesId: 'S1' })
        expect(bySeries.total).toBeGreaterThan(0)
        expect(bySeries.items.every((item) => item.series?.id === 'S1')).toBe(true)

        const byTitle = listWorks(database, { limit: 5, sort: 'title', direction: 'asc' })
        const expectedFirstTitle = Array.from({ length: WORK_COUNT }, (_v, index) => index)
            .filter((index) => index % 16 !== 0)
            .sort((left, right) => left - right)[0]
        expect(byTitle.items[0]?.title).toBe(`作品-${String(expectedFirstTitle).padStart(3, '0')}`)
        for (let index = 1; index < byTitle.items.length; index += 1) {
            const previous = byTitle.items[index - 1]
            const current = byTitle.items[index]
            expect(previous && current && previous.title <= current.title).toBe(true)
        }

        const byPages = listWorks(database, { limit: 10, sort: 'pages', direction: 'desc' })
        for (let index = 1; index < byPages.items.length; index += 1) {
            const previous = byPages.items[index - 1]
            const current = byPages.items[index]
            expect(previous && current && previous.pageCount >= current.pageCount).toBe(true)
        }

        expect(() => listWorks(database, { limit: 10, cursor: '坏游标' })).toThrow(AppError)
    })

    it('批量读取标签使用固定大小 IN，SQL 文本不随条数或尾块变化', () => {
        const fixture = createFixture()
        const { database, calls } = instrument(fixture.pixiv)
        bindLocalMatchCore(database, fixture.core)
        // 超过单块 200：250 件作品会分两块读取标签。
        const page = listWorks(database, { limit: 250 })
        expect(page.items).toHaveLength(250)
        const tagCalls = calls.filter((call) => call.sql.includes('WHERE it.illust_id IN ('))
        expect(tagCalls).toHaveLength(2)
        expect(tagCalls[0]?.sql).toBe(tagCalls[1]?.sql)
        expect(tagCalls[0]?.args).toHaveLength(PIXIV_ID_CHUNK_SIZE)
        expect(tagCalls[1]?.args).toHaveLength(PIXIV_ID_CHUNK_SIZE)
        expect(tagCalls[0]?.sql.split('?').length).toBe(PIXIV_ID_CHUNK_SIZE + 1)

        // 250 个标签图标查询同样分成两块、复用同一条 SQL。
        calls.length = 0
        const unknownTags = Array.from({ length: 249 }, (_v, index) => `unknown-${String(index)}`)
        const icons = readPixivTagIcons(database, [...unknownTags, 'tag-one'])
        expect(icons).toHaveLength(250)
        const iconCalls = calls.filter((call) =>
            call.sql.includes('FROM pixiv_tags WHERE tag IN ('),
        )
        expect(iconCalls).toHaveLength(2)
        expect(iconCalls[0]?.sql).toBe(iconCalls[1]?.sql)
        expect(iconCalls[0]?.args).toHaveLength(PIXIV_ID_CHUNK_SIZE)
    })

    it('统计总数与作品详情按版本缓存，写入后自动失效', () => {
        const fixture = createFixture()
        const { database, calls } = instrument(fixture.pixiv)
        bindLocalMatchCore(database, fixture.core)

        const page1 = listWorks(database, { limit: 10 })
        const totalSql = 'SELECT COUNT(*) AS total FROM main.pixiv_illusts AS w'
        expect(calls.filter((call) => call.sql.includes(totalSql))).toHaveLength(1)
        calls.length = 0
        // 翻页只换游标、不换筛选谓词：总数命中缓存，不再重算 COUNT。
        listWorks(database, { limit: 10, cursor: page1.nextCursor ?? undefined })
        expect(calls.filter((call) => call.sql.includes(totalSql))).toHaveLength(0)

        calls.length = 0
        const detail = readPixivWorkDetail(database, '1008')
        expect(detail).not.toBeNull()
        expect(detail?.illustId).toBe('1008')
        expect(detail?.tags).toEqual(['tag-one', 'tag-two'])
        expect(detail?.pages).toHaveLength(detail?.pageCount ?? 0)
        expect(detail?.pages[1]?.remoteThumbUrl).toContain('_p1_master1200.jpg')
        const detailSelect = 'FROM main.pixiv_illusts AS w WHERE w.illust_id = ?'
        expect(calls.filter((call) => call.sql.includes(detailSelect))).toHaveLength(1)
        calls.length = 0
        const again = readPixivWorkDetail(database, '1008')
        expect(again).toEqual(detail)
        expect(calls.filter((call) => call.sql.includes(detailSelect))).toHaveLength(0)
        expect(readPixivWorkDetail(database, '不存在')).toBeNull()

        // 直接写入新作品（行数签名变化）后，总数与详情缓存都要失效并看到新数据。
        fixture.pixiv
            .prepare(
                `INSERT INTO main.pixiv_illusts (
                    illust_id, title, user_name, page_count, fetched_at, status, illust_type,
                    x_restrict, stats_json, description, origin, has_local_ever
                 ) VALUES ('2000', '新作品', '作者-9', 1, 9999, 'ok', 'illust', 0, '{}', '', 'local', 0)`,
            )
            .run()
        expect(listWorks(database, { limit: 5 }).total).toBe(VISIBLE_COUNT + 1)
        expect(readPixivWorkDetail(database, '2000')?.title).toBe('新作品')
    })

    it('同一作品多分P合并时缩略图优先取 P0（本地最小的分P）', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-pages-'))
        dirs.push(dir)
        const core = openAppDatabase(join(dir, 'app.db'))
        databases.push(core)
        const pixiv = openSqliteDatabase(join(dir, 'pixiv.db'), {
            schema: pixivDatabaseSchemaSql,
            schemaVersion: pixivDatabaseSchemaVersion,
            foreignKeys: false,
        })
        databases.push(pixiv)
        bindLocalMatchCore(pixiv, core)
        const rootA = join(dir, 'album-a')
        const rootB = join(dir, 'album-b')
        const albumA = insertAlbumRecord(core, { path: rootA, type: 'normal', name: 'A' })
        const albumB = insertAlbumRecord(core, { path: rootB, type: 'normal', name: 'B' })
        createAlbumPackage(rootA, { name: 'A', albumId: albumA })
        createAlbumPackage(rootB, { name: 'B', albumId: albumB })
        const storeA = openAlbumStore(core, albumA)
        const storeB = openAlbumStore(core, albumB)
        // 较早的相册里放 P1（第 2 页），较晚的相册里放 P0（第 1 页）。
        storeA.insertFile({
            file_id: 1,
            storage_key: '19000_p1.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 10,
            width: 222,
            height: 333,
            taken_at: 10,
        })
        storeB.insertFile({
            file_id: 1,
            storage_key: '19000_p0.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 10,
            width: 111,
            height: 222,
            taken_at: 10,
        })
        pixiv
            .prepare(
                `INSERT INTO main.pixiv_illusts (
                    illust_id, title, user_name, page_count, fetched_at, status, illust_type,
                    x_restrict, sanity_level, stats_json, description, origin, has_local_ever
                 ) VALUES ('19000', '多分P作品', '作者', 2, 100, 'ok', 'illust', 0, 1, '{}', '', 'local', 1)`,
            )
            .run()
        const list = listPixivWorks(
            pixiv,
            { limit: 10, sort: 'updated', direction: 'desc' },
            { thumbUrl: () => 'signed' },
        )
        const item = list.items.find((entry) => entry.illustId === '19000')
        expect(item).toBeDefined()
        expect(item?.firstLocal).toEqual({ albumId: albumB, seq: 1 })
        expect(item?.coverWidth).toBe(111)
        expect(item?.coverHeight).toBe(222)
        expect(item?.coverThumbUrl).toBe('signed')
        expect(item?.localPages).toBe(2)
    })

    it('作者/标签/总览聚合接口在资料库上仍可正常执行', () => {
        const fixture = createFixture()
        const { database } = instrument(fixture.pixiv)
        bindLocalMatchCore(database, fixture.core)
        const authors = listPixivAuthors(database, { limit: 20 })
        expect(authors.total).toBeGreaterThan(0)
        expect(authors.items.some((item) => item.userId === '100')).toBe(true)
        const tags = listPixivTags(database, { limit: 20 })
        expect(tags.items.find((item) => item.tag === 'rare')?.works).toBe(7)
        expect(tags.items.find((item) => item.tag === 'tag-one')?.works).toBe(WORK_COUNT)
        const overview = readPixivOverview(database)
        expect(overview.works.local).toBe(WORK_COUNT)
        expect(overview.tags.local).toBe(3)
    })

    it('暂时失败的待同步仍计入 failed，已入资料库的不计待同步', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-sync-counts-'))
        dirs.push(dir)
        const core = openAppDatabase(join(dir, 'app.db'))
        databases.push(core)
        const pixiv = openSqliteDatabase(join(dir, 'pixiv.db'), {
            schema: pixivDatabaseSchemaSql,
            schemaVersion: pixivDatabaseSchemaVersion,
            foreignKeys: false,
        })
        databases.push(pixiv)
        bindLocalMatchCore(pixiv, core)
        const root = join(dir, 'album')
        const albumId = insertAlbumRecord(core, { path: root, type: 'normal', name: 'A' })
        createAlbumPackage(root, { name: 'A', albumId })
        const store = openAlbumStore(core, albumId)
        for (const [index, key] of ['25001_p0.jpg', '25002_p0.jpg', '25003_p0.jpg'].entries()) {
            store.insertFile({
                file_id: index + 1,
                storage_key: key,
                mime: 'image/jpeg',
                kind: 'image',
                size: 10,
                added_at: 10,
                width: 100,
                height: 100,
                taken_at: 10,
            })
        }
        pixiv
            .prepare(
                `INSERT INTO main.pixiv_illusts (
                    illust_id, title, user_name, page_count, fetched_at, status,
                    illust_type, x_restrict, sanity_level, stats_json, description,
                    origin, has_local_ever
                 ) VALUES ('25001', '已同步', '作者', 1, 100, 'ok', 'illust', 0, 1, '{}', '', 'local', 1)`,
            )
            .run()
        // 25002 已写入资料库；25003 暂时失败等待重试。
        pixiv
            .prepare(
                `INSERT INTO main.pixiv_sync_queue (illust_id, requested_at, attempts, next_retry_at, last_error)
                 VALUES ('25003', 100, 2, 9999999999, 'Pixiv 请求失败：HTTP 503')`,
            )
            .run()
        const counts = readPixivSyncCounts(pixiv)
        expect(counts.total).toBe(3)
        expect(counts.linked).toBe(1)
        expect(counts.pending).toBe(2)
        expect(counts.failed).toBe(1)
    })
})
