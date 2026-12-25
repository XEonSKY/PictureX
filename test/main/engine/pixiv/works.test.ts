import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    AppError,
    pixivAuthorPageSchema,
    pixivExportResultSchema,
    pixivTagPageSchema,
    pixivWorkDetailSchema,
    pixivWorkPageSchema,
} from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { exportPixivData } from '../../../../src/main/domain/pixiv/export.ts'
import {
    createPixivImageCache,
    pixivImageCacheKey,
} from '../../../../src/main/domain/pixiv/image-cache.ts'
import {
    listPixivAuthors,
    listPixivTags,
    listPixivTagsAsync,
    listPixivWorks,
    readPixivTagIcons,
    readPixivOverview,
    readPixivOverviewAsync,
    readPixivWorkDetail,
    refreshTagCovers,
} from '../../../../src/main/domain/pixiv/works.ts'

/** 测试相册 ID。 */
const albumId = '0123456789ab'

/** 第二个相册 ID。 */
const secondAlbumId = 'abcdef012345'

let dataDir: string | undefined
let database: AppDatabase | undefined

/**
 * 插入一件 Pixiv 作品。
 *
 * @param db 应用数据库
 * @param work 作品字段
 * @returns 无
 */
function insertWork(
    db: AppDatabase,
    work: {
        id: string
        title: string
        userName?: string
        userId?: string | null
        pageCount?: number
        tags?: string[]
        translatedTags?: string[]
        thumbUrl?: string | null
        fetchedAt?: number
        localEver?: boolean
    },
): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at,
            has_local_ever
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?, ?)`,
    ).run(
        work.id,
        work.title,
        work.userName ?? '画师 A',
        work.userId === undefined ? '77' : work.userId,
        work.pageCount ?? 1,
        work.thumbUrl === undefined ? `https://img/${work.id}_sq.jpg` : work.thumbUrl,
        JSON.stringify(work.tags ?? ['風景']),
        JSON.stringify(work.translatedTags ?? []),
        JSON.stringify(
            Array.from(
                { length: work.pageCount ?? 1 },
                (_item, index) => `https://img/${work.id}_p${String(index)}.jpg`,
            ),
        ),
        work.fetchedAt ?? 1000,
        work.fetchedAt ?? 1000,
        work.localEver === true ? 1 : 0,
    )
}

/**
 * 插入一个资产。
 *
 * @param db 应用数据库
 * @param album 相册 ID
 * @param seq 资产序号
 * @param filename 文件名
 * @returns 无
 */
function insertAsset(db: AppDatabase, album: string, seq: number, filename: string): void {
    const hex = seq.toString(16).padStart(8, '0')
    db.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', ?)`,
    ).run(
        album,
        seq,
        hex,
        '00000001',
        `00000001-${album}-${hex}`,
        `media/${filename}`,
        filename,
        seq,
    )
}

/**
 * 创建临时数据目录与数据库。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-works-'))
    database = openAppDatabase(join(dataDir, 'app.db'))
    database
        .prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)')
        .run(albumId, join(dataDir, 'album'), '测试相册', 1)
    database
        .prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)')
        .run(secondAlbumId, join(dataDir, 'album2'), '第二相册', 1)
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

describe('Pixiv 本地作品查询', () => {
    it('作品列表按 keyset 分页且不重不漏', () => {
        const db = createFixture()
        for (let index = 0; index < 5; index += 1) {
            insertWork(db, {
                id: String(100 + index),
                title: `作品 ${String(index)}`,
                fetchedAt: 1000 + index,
            })
        }

        const first = listPixivWorks(db, { limit: 2, sort: 'updated', direction: 'desc' })
        // 响应 schema 是路由强校验的，这里先保证输出符合契约。
        expect(() => pixivWorkPageSchema.parse(first)).not.toThrow()
        expect(first.items.map((item) => item.illustId)).toEqual(['104', '103'])
        expect(first.nextCursor).not.toBeNull()

        const second = listPixivWorks(db, {
            limit: 2,
            sort: 'updated',
            direction: 'desc',
            cursor: first.nextCursor as string,
        })
        expect(second.items.map((item) => item.illustId)).toEqual(['102', '101'])

        const third = listPixivWorks(db, {
            limit: 2,
            sort: 'updated',
            direction: 'desc',
            cursor: second.nextCursor as string,
        })
        expect(third.items.map((item) => item.illustId)).toEqual(['100'])
        expect(third.nextCursor).toBeNull()
    })

    it('offset 直接取目标窗口，供滚动条跳转', () => {
        const db = createFixture()
        for (let index = 0; index < 5; index += 1) {
            insertWork(db, {
                id: String(100 + index),
                title: `作品 ${String(index)}`,
                fetchedAt: 1000 + index,
            })
        }

        const middle = listPixivWorks(db, {
            limit: 2,
            offset: 2,
            sort: 'updated',
            direction: 'desc',
        })
        expect(middle.items.map((item) => item.illustId)).toEqual(['102', '101'])
        expect(middle.total).toBe(5)

        const tail = listPixivWorks(db, {
            limit: 2,
            offset: 4,
            sort: 'updated',
            direction: 'desc',
        })
        expect(tail.items.map((item) => item.illustId)).toEqual(['100'])
        expect(tail.nextCursor).toBeNull()
    })

    it('支持搜索、作者与标签过滤，并按标题/页数排序', () => {
        const db = createFixture()
        insertWork(db, {
            id: '201',
            title: '海边少女',
            userName: '海边画师',
            userId: '1',
            tags: ['風景', '海'],
        })
        insertWork(db, {
            id: '202',
            title: '雪山',
            userName: '山画师',
            userId: '2',
            tags: ['風景'],
            pageCount: 4,
        })
        insertWork(db, {
            id: '203',
            title: 'Alps',
            userName: '雪山画师',
            userId: '2',
            tags: ['山'],
            pageCount: 2,
        })

        const bySearch = listPixivWorks(db, {
            limit: 60,
            search: '海边',
            sort: 'updated',
            direction: 'desc',
        })
        expect(bySearch.items.map((item) => item.illustId)).toEqual(['201'])

        const byAuthor = listPixivWorks(db, {
            limit: 60,
            authorId: '2',
            sort: 'title',
            direction: 'asc',
        })
        expect(byAuthor.items.map((item) => item.title)).toEqual(['Alps', '雪山'])

        const byTag = listPixivWorks(db, {
            limit: 60,
            tag: '風景',
            sort: 'pages',
            direction: 'desc',
        })
        expect(byTag.items.map((item) => item.illustId)).toEqual(['202', '201'])

        expect(() =>
            listPixivWorks(db, { limit: 60, sort: 'title', direction: 'asc', cursor: '坏游标' }),
        ).toThrow(AppError)
    })

    it('作者汇总按作品数倒序并统计本地页数', () => {
        const db = createFixture()
        insertWork(db, {
            id: '301',
            title: 'A1',
            userId: '1',
            userName: '作者一',
            pageCount: 3,
            fetchedAt: 3000,
        })
        insertWork(db, { id: '302', title: 'A2', userId: '1', userName: '作者一', pageCount: 2 })
        insertWork(db, { id: '303', title: 'B1', userId: '2', userName: '作者二', pageCount: 2 })
        insertAsset(db, albumId, 1, '301_p0.jpg')
        insertAsset(db, albumId, 2, '301_p1.jpg')
        insertAsset(db, secondAlbumId, 1, '301_p1.jpg')
        insertAsset(db, albumId, 3, '303_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '301', 0)
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 2, '301', 1)
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(secondAlbumId, 1, '301', 1)
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 3, '303', 0)

        const page = listPixivAuthors(db, { limit: 60 })
        expect(() => pixivAuthorPageSchema.parse(page)).not.toThrow()
        expect(page.items.map((item) => item.userId)).toEqual(['1', '2'])
        expect(page.items[0]).toMatchObject({ works: 2, localPages: 2, assetCount: 3 })
        expect(page.items[0]!.coverThumbUrl).toContain('301')
        expect(page.nextCursor).toBeNull()
    })

    it('缺作者 ID 的历史作品按 name:<昵称> 聚合且 online 为 false', () => {
        const db = createFixture()
        insertWork(db, {
            id: '311',
            title: 'L1',
            userId: null,
            userName: '离线画师',
            pageCount: 2,
            fetchedAt: 5000,
        })
        insertWork(db, { id: '312', title: 'L2', userId: '', userName: '离线画师' })
        insertWork(db, { id: '313', title: 'O1', userId: '77', userName: '在线画师' })
        // 昵称为空的行无法按键区分，不参与作者聚合。
        insertWork(db, { id: '314', title: '空昵称', userId: null, userName: '' })
        insertAsset(db, albumId, 1, '311_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '311', 0)

        const page = listPixivAuthors(db, { limit: 60 })
        expect(() => pixivAuthorPageSchema.parse(page)).not.toThrow()
        expect(page.total).toBe(2)
        expect(page.items.map((item) => [item.userId, item.online, item.works])).toEqual([
            ['name:离线画师', false, 2],
            ['77', true, 1],
        ])
        expect(page.items[0]).toMatchObject({ userName: '离线画师', localPages: 1, assetCount: 1 })

        // 仅本地键同样能筛出该作者的作品；数字键的行为保持不变。
        const local = listPixivWorks(db, {
            limit: 60,
            authorId: 'name:离线画师',
            sort: 'updated',
            direction: 'desc',
        })
        expect(local.items.map((item) => item.illustId)).toEqual(['311', '312'])
        expect(local.total).toBe(2)
        const online = listPixivWorks(db, {
            limit: 60,
            authorId: '77',
            sort: 'updated',
            direction: 'desc',
        })
        expect(online.items.map((item) => item.illustId)).toEqual(['313'])

        // 作者游标的键带冒号：第一页收尾后必须能准确翻到第二页。
        const first = listPixivAuthors(db, { limit: 1 })
        expect(first.items.map((item) => item.userId)).toEqual(['name:离线画师'])
        const second = listPixivAuthors(db, { limit: 1, cursor: first.nextCursor as string })
        expect(second.items.map((item) => item.userId)).toEqual(['77'])
        expect(second.nextCursor).toBeNull()
    })

    it('标签汇总按出现次数倒序并统计本地页数', () => {
        const db = createFixture()
        insertWork(db, { id: '401', title: 'T1', tags: ['風景', '海'] })
        insertWork(db, { id: '402', title: 'T2', tags: ['風景'] })
        insertAsset(db, albumId, 1, '401_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '401', 0)

        const all = listPixivTags(db, { limit: 60 })
        expect(() => pixivTagPageSchema.parse(all)).not.toThrow()
        expect(all.items.map((item) => item.tag)).toEqual(['風景', '海'])
        expect(all.items[0]).toMatchObject({ works: 2, localPages: 1 })

        const searched = listPixivTags(db, { limit: 60, search: '海' })
        expect(searched.items.map((item) => item.tag)).toEqual(['海'])
    })

    it('列表返回与筛选一致的 total，作品带上游缩略图地址', () => {
        const db = createFixture()
        insertWork(db, { id: '701', title: '海边', tags: ['風景'], pageCount: 2 })
        insertWork(db, { id: '702', title: '雪山', tags: ['風景'] })
        insertWork(db, { id: '703', title: '海边 2', tags: ['山'] })

        const all = listPixivWorks(db, { limit: 1, sort: 'updated', direction: 'desc' })
        expect(() => pixivWorkPageSchema.parse(all)).not.toThrow()
        expect(all.items).toHaveLength(1)
        expect(all.total).toBe(3)
        expect(all.items[0]!.remoteThumbUrl).toBe('https://img/703_sq.jpg')

        // 翻页不改变总数：游标是分页状态，不是筛选条件。
        const paged = listPixivWorks(db, {
            limit: 2,
            sort: 'updated',
            direction: 'desc',
            cursor: all.nextCursor as string,
        })
        expect(paged.total).toBe(3)

        const byTag = listPixivWorks(db, {
            limit: 60,
            tag: '風景',
            sort: 'title',
            direction: 'asc',
        })
        expect(byTag.total).toBe(2)

        const bySearch = listPixivWorks(db, {
            limit: 60,
            search: '海边',
            sort: 'title',
            direction: 'asc',
        })
        expect(bySearch.total).toBe(2)

        expect(listPixivAuthors(db, { limit: 60 }).total).toBe(1)
        expect(listPixivTags(db, { limit: 1 }).total).toBe(2)
        expect(listPixivTags(db, { limit: 60, search: '山' }).total).toBe(1)
    })

    it('作者汇总带头像；资料表没有头像时为 null', () => {
        const db = createFixture()
        insertWork(db, { id: '801', title: 'A1', userId: '11', userName: '有头像' })
        insertWork(db, { id: '802', title: 'B1', userId: '12', userName: '无头像' })
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, fetched_at)
             VALUES (?, ?, ?, ?)`,
        ).run('11', '有头像', 'https://img/avatar-11.jpg', 1000)

        const page = listPixivAuthors(db, { limit: 60 })
        expect(() => pixivAuthorPageSchema.parse(page)).not.toThrow()
        const byId = new Map(page.items.map((item) => [item.userId, item]))
        expect(byId.get('11')?.avatarUrl).toBe('https://img/avatar-11.jpg')
        // 没有资料时不拿封面顶替头像。
        expect(byId.get('12')?.avatarUrl).toBeNull()
    })

    it('标签汇总带译名与标签详情图标，只认 pixpedia 来源', () => {
        const db = createFixture()
        insertWork(db, {
            id: '821',
            title: '旧',
            tags: ['風景'],
            translatedTags: ['风景'],
            thumbUrl: 'https://img/821_sq.jpg',
            fetchedAt: 1000,
        })
        insertWork(db, {
            id: '822',
            title: '新',
            tags: ['風景', '夜'],
            translatedTags: ['风景', '夜晚'],
            thumbUrl: 'https://img/822_sq.jpg',
            fetchedAt: 2000,
        })
        // 译名只取标签资料表；未补全的标签返回空串。
        db.prepare(
            'INSERT INTO pixiv_tags (tag, translated_name, fetched_at) VALUES (?, ?, ?)',
        ).run('風景', 'Scenery', 1000)
        // 旧版本用搜索首图充当推荐图：没有 pixpedia 来源标记，不再展示。
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_fetched_at)
             VALUES (?, '', ?, ?)`,
        ).run('夜', 'https://i.pximg.net/old-search-cover.jpg', 1_700_000_000)

        const page = listPixivTags(db, { limit: 60 })
        expect(() => pixivTagPageSchema.parse(page)).not.toThrow()
        const byTag = new Map(page.items.map((item) => [item.tag, item]))
        // 没有图标时只剩占位：不再拿作品的上游缩略图或本地资产顶替。
        expect(byTag.get('風景')).toMatchObject({
            translatedName: 'Scenery',
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
            works: 2,
            complete: true,
        })
        expect(byTag.get('夜')).toMatchObject({
            translatedName: '',
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
            complete: false,
        })

        // 写入标签详情图标后：未落盘时回退上游地址。
        db.prepare(
            `UPDATE pixiv_tags
             SET cover_url = ?, cover_fetched_at = ?, cover_source = 'pixpedia'
             WHERE tag = ?`,
        ).run('https://i.pximg.net/tag-icon.jpg', 1_700_000_000, '風景')
        const withIcon = listPixivTags(db, { limit: 60 }).items.find((item) => item.tag === '風景')
        expect(withIcon).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: 'https://i.pximg.net/tag-icon.jpg',
            coverSource: 'remote',
            coverFetchedAt: 1_700_000_000_000,
            complete: true,
        })
    })

    it('标签图标解析：已落盘标签详情图标 → 标签详情图标地址 → 占位', () => {
        const db = createFixture()
        // 三条作品分别带不同标签，便于把三种图标状态放在同一份列表里比对。
        insertWork(db, { id: '831', title: '有本地图', tags: ['本地'], fetchedAt: 1000 })
        insertWork(db, { id: '832', title: '只有推荐图', tags: ['远程'], fetchedAt: 1000 })
        insertWork(db, { id: '833', title: '什么都没有', tags: ['空'], fetchedAt: 1000 })
        insertAsset(db, albumId, 1, '831_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '831', 0)
        db.prepare(
            `INSERT INTO pixiv_tags
                (tag, translated_name, cover_url, cover_local_key, cover_fetched_at, cover_source)
             VALUES (?, '', ?, ?, ?, 'pixpedia')`,
        ).run(
            '远程',
            'https://i.pximg.net/remote.jpg',
            'abcdef0123456789abcdef0123456789',
            1_700_000_000,
        )
        // 旧版来源标记为空：即使有 URL 与缓存键也不展示。
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_local_key, cover_fetched_at)
             VALUES (?, '', ?, ?, ?)`,
        ).run(
            '本地',
            'https://i.pximg.net/old.jpg',
            'fedcba9876543210fedcba9876543210',
            1_700_000_000,
        )

        const view = {
            thumbUrl: (album: string, seq: number) => `thumb://${album}/${String(seq)}`,
            localUrl: (key: string) => `cache://${key}`,
        }
        const page = listPixivTags(db, { limit: 60 }, view)
        expect(() => pixivTagPageSchema.parse(page)).not.toThrow()
        const byTag = new Map(page.items.map((item) => [item.tag, item]))

        // 本地最新资产与旧版搜索推荐图都不再充当标签图标。
        expect(byTag.get('本地')).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
        })
        // 已落盘的标签详情图标走签名地址，同时保留上游地址作兜底。
        expect(byTag.get('远程')).toMatchObject({
            coverLocalUrl: 'cache://abcdef0123456789abcdef0123456789',
            coverRemoteUrl: 'https://i.pximg.net/remote.jpg',
            coverSource: 'local',
            coverFetchedAt: 1_700_000_000_000,
            complete: true,
        })
        // 没有落盘键时回退标签详情图标的上游地址；什么都没有则占位。
        db.prepare('UPDATE pixiv_tags SET cover_local_key = NULL WHERE tag = ?').run('远程')
        const remoteOnly = listPixivTags(db, { limit: 60 }, view)
        expect(remoteOnly.items.find((item) => item.tag === '远程')).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: 'https://i.pximg.net/remote.jpg',
            coverSource: 'remote',
        })
        expect(byTag.get('空')).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
        })
    })

    it('本地作品资产不再充当标签图标，统一等标签详情图标', () => {
        const db = createFixture()
        insertWork(db, { id: '841', title: '老作品', tags: ['风景'], fetchedAt: 1000 })
        insertWork(db, { id: '842', title: '新作品', tags: ['风景'], fetchedAt: 2000 })
        insertAsset(db, albumId, 1, '841_p0.jpg')
        insertAsset(db, albumId, 2, '842_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '841', 0)
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 2, '842', 0)

        const view = {
            thumbUrl: (album: string, seq: number) => `thumb://${album}/${String(seq)}`,
            localUrl: (key: string) => `cache://${key}`,
        }
        const page = listPixivTags(db, { limit: 60 }, view)
        expect(page.items.find((item) => item.tag === '风景')).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
            coverFetchedAt: 0,
            works: 2,
            localPages: 2,
        })
    })

    it('作者封面四级回退：落盘封面 → 上游封面 → 作品缩略图 → 头像', () => {
        const db = createFixture()
        insertWork(db, { id: '851', title: 'S1', userId: '11', userName: 'S1 作者' })
        insertWork(db, { id: '852', title: 'S2', userId: '12', userName: 'S2 作者' })
        insertWork(db, { id: '853', title: 'S3', userId: '13', userName: 'S3 作者' })
        insertWork(db, { id: '854', title: 'S4', userId: '14', userName: 'S4 作者' })
        const insertAuthor = db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, cover_url, cover_local_key)
             VALUES (?, ?, ?, ?, ?)`,
        )
        insertAuthor.run('11', 'S1 作者', 'https://img/a11.jpg', 'https://img/c11.jpg', 'k11')
        insertAuthor.run('12', 'S2 作者', 'https://img/a12.jpg', 'https://img/c12.jpg', null)
        insertAuthor.run('13', 'S3 作者', 'https://img/a13.jpg', null, null)
        insertAuthor.run('14', 'S4 作者', 'https://img/a14.jpg', null, null)
        // 14 号没有作品缩略图，只能回落到头像。
        db.prepare('UPDATE pixiv_illusts SET thumb_url = NULL WHERE id = ?').run('854')

        const view = { localUrl: (key: string) => `cache://${key}` }
        const page = listPixivAuthors(db, { limit: 60 }, view)
        expect(() => pixivAuthorPageSchema.parse(page)).not.toThrow()
        const byId = new Map(page.items.map((item) => [item.userId, item]))
        expect(byId.get('11')?.coverThumbUrl).toBe('cache://k11')
        expect(byId.get('12')?.coverThumbUrl).toBe('https://img/c12.jpg')
        expect(byId.get('13')?.coverThumbUrl).toBe('https://img/853_sq.jpg')
        expect(byId.get('14')?.coverThumbUrl).toBe('https://img/a14.jpg')
        // 有资料行即视为已补全，仅本地昵称键的作者永远为 false。
        expect(byId.get('11')?.complete).toBe(true)
    })

    it('批量补全标签图标：只走标签详情接口，落盘并标记 pixpedia 来源', async () => {
        const db = createFixture()
        insertWork(db, { id: '861', title: 'R1', tags: ['推荐'] })
        // 旧来源的封面即使时间很新也不算有效图标：必须由标签详情接口重新抓取。
        db.prepare(
            `INSERT INTO pixiv_tags
                (tag, translated_name, fetched_at, cover_url, cover_fetched_at, cover_source)
             VALUES (?, ?, ?, ?, ?, '')`,
        ).run('推荐', '旧译名', 1, 'https://i.pximg.net/old-search-cover.jpg', 1_700_000_000)
        const cacheDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-tagcover-'))
        const dirs: string[] = [cacheDir]
        const requests: string[] = []
        const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            'base64',
        )
        const cache = createPixivImageCache({
            dataDir: cacheDir,
            fetchImpl: (async () =>
                new Response(png, {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                })) as typeof fetch,
        })
        const result = await refreshTagCovers({
            database: db,
            cache,
            tags: ['推荐'],
            now: () => 1_700_000_000_000,
            client: {
                tagDetail: async (word) => {
                    requests.push(word)
                    return {
                        tag: word,
                        abstract: '',
                        imageUrl: 'https://i.pximg.net/tag-icon.jpg',
                        illustId: '9001',
                        yomigana: '',
                    }
                },
            },
        })

        expect(result).toEqual({ fetched: 1, skipped: 0, failed: 0 })
        expect(requests).toEqual(['推荐'])
        const row = db
            .prepare(
                `SELECT cover_url, cover_local_key, cover_fetched_at, cover_source, translated_name
                 FROM pixiv_tags WHERE tag = ?`,
            )
            .get('推荐') as {
            cover_url: string
            cover_local_key: string
            cover_fetched_at: number
            cover_source: string
            translated_name: string
        }
        expect(row.cover_url).toBe('https://i.pximg.net/tag-icon.jpg')
        expect(row.cover_local_key).toBe(pixivImageCacheKey('https://i.pximg.net/tag-icon.jpg'))
        expect(row.cover_fetched_at).toBe(1_700_000_000)
        expect(row.cover_source).toBe('pixpedia')
        // 批量补图标不动译名。
        expect(row.translated_name).toBe('旧译名')

        const icons = readPixivTagIcons(db, ['推荐', '不存在'], {
            localUrl: (key) => `cache://${key}`,
        })
        expect(icons).toEqual([
            {
                tag: '推荐',
                coverLocalUrl: `cache://${pixivImageCacheKey('https://i.pximg.net/tag-icon.jpg')}`,
                coverRemoteUrl: 'https://i.pximg.net/tag-icon.jpg',
                coverSource: 'local',
                coverFetchedAt: 1_700_000_000_000,
            },
            {
                tag: '不存在',
                coverLocalUrl: null,
                coverRemoteUrl: null,
                coverSource: 'placeholder',
                coverFetchedAt: 0,
            },
        ])

        // 7 天内再次请求直接跳过，不打上游。
        const again = await refreshTagCovers({
            database: db,
            cache,
            tags: ['推荐'],
            now: () => 1_700_000_000_000 + 6 * 24 * 60 * 60 * 1000,
            client: {
                tagDetail: async () => {
                    throw new Error('不应重新搜索')
                },
            },
        })
        expect(again).toEqual({ fetched: 0, skipped: 1, failed: 0 })

        // refresh=true 忽略新鲜窗口强制重抓。
        const forced = await refreshTagCovers({
            database: db,
            tags: ['推荐'],
            refresh: true,
            now: () => 1_700_000_000_000 + 2 * 24 * 60 * 60 * 1000,
            client: {
                tagDetail: async (word) => ({
                    tag: word,
                    abstract: '',
                    imageUrl: 'https://i.pximg.net/tag-icon-v2.jpg',
                    illustId: '9001',
                    yomigana: '',
                }),
            },
        })
        expect(forced).toEqual({ fetched: 1, skipped: 0, failed: 0 })
        expect(
            (
                db.prepare('SELECT cover_url FROM pixiv_tags WHERE tag = ?').get('推荐') as {
                    cover_url: string
                }
            ).cover_url,
        ).toBe('https://i.pximg.net/tag-icon-v2.jpg')

        // 上游没有标签图标：清掉旧来源的 URL 并写入 pixpedia 标记，之后同窗口内不再重抓。
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_local_key, cover_fetched_at)
             VALUES (?, '', ?, ?, ?)`,
        ).run('无图', 'https://i.pximg.net/old-local.jpg', 'oldkey', 1)
        const noIcon = await refreshTagCovers({
            database: db,
            tags: ['无图'],
            now: () => 1_700_000_000_000,
            client: {
                tagDetail: async (word) => ({
                    tag: word,
                    abstract: '',
                    imageUrl: null,
                    illustId: null,
                    yomigana: '',
                }),
            },
        })
        expect(noIcon).toEqual({ fetched: 1, skipped: 0, failed: 0 })
        const cleared = db
            .prepare(
                `SELECT cover_url, cover_local_key, cover_fetched_at, cover_source
                 FROM pixiv_tags WHERE tag = ?`,
            )
            .get('无图') as {
            cover_url: string | null
            cover_local_key: string | null
            cover_fetched_at: number
            cover_source: string
        }
        expect(cleared).toEqual({
            cover_url: null,
            cover_local_key: null,
            cover_fetched_at: 1_700_000_000,
            cover_source: 'pixpedia',
        })
        const skippedNoIcon = await refreshTagCovers({
            database: db,
            tags: ['无图'],
            now: () => 1_700_000_000_000 + 60 * 60 * 1000,
            client: {
                tagDetail: async () => {
                    throw new Error('没有图标的标签应复用新鲜窗口')
                },
            },
        })
        expect(skippedNoIcon).toEqual({ fetched: 0, skipped: 1, failed: 0 })

        // 单个标签失败不阻断整批，失败标签保持旧值。
        const partial = await refreshTagCovers({
            database: db,
            tags: ['不存在', '推荐'],
            refresh: true,
            now: () => 1_700_000_000_000,
            client: {
                tagDetail: async (word) => {
                    if (word === '不存在') {
                        throw new Error('upstream down')
                    }
                    return {
                        tag: word,
                        abstract: '',
                        imageUrl: 'https://i.pximg.net/tag-icon-v3.jpg',
                        illustId: '9001',
                        yomigana: '',
                    }
                },
            },
            onError: () => undefined,
        })
        expect(partial).toEqual({ fetched: 1, skipped: 0, failed: 1 })
        expect(readPixivTagIcons(db, ['不存在'])[0]).toMatchObject({
            coverSource: 'placeholder',
            coverFetchedAt: 0,
        })
        for (const dir of dirs) {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('作品详情补齐缺页的 null 映射', () => {
        const db = createFixture()
        insertWork(db, {
            id: '501',
            title: '多页',
            pageCount: 3,
            thumbUrl: 'https://img/501_sq.jpg',
        })
        insertAsset(db, albumId, 1, '501_p0.jpg')
        insertAsset(db, albumId, 2, '501_p2.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '501', 0)
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 2, '501', 2)

        const detail = readPixivWorkDetail(db, '501')
        expect(() => pixivWorkDetailSchema.parse(detail)).not.toThrow()
        expect(detail?.pages).toHaveLength(3)
        expect(detail?.pages[0]).toMatchObject({ pageIndex: 1, seq: 1, albumId })
        expect(detail?.pages[1]).toMatchObject({
            pageIndex: 2,
            seq: null,
            albumId: null,
            thumbUrl: 'https://img/501_p1.jpg',
        })
        expect(detail?.pages[2]).toMatchObject({ pageIndex: 3, seq: 2 })
        expect(readPixivWorkDetail(db, '999')).toBeNull()
    })
})

describe('Pixiv 本地数据导出', () => {
    it('导出未压缩 .pixdb，覆盖全部自有表且计数一致', async () => {
        const db = createFixture()
        insertWork(db, {
            id: '601',
            title: '导出作品',
            userId: '9',
            userName: '导出画师',
            pageCount: 2,
        })
        insertAsset(db, albumId, 1, '601_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '601', 0)
        db.prepare(
            `UPDATE pixiv_illusts
             SET series_id = '900', series_title = '连载', series_order = 1, x_restrict = 1,
                 has_local_ever = 1
             WHERE id = '601'`,
        ).run()

        const result = await exportPixivData(db, dataDir as string)
        expect(() => pixivExportResultSchema.parse(result)).not.toThrow()
        expect(result.path).toContain(join('exports'))
        expect(result.path.endsWith('.pixdb')).toBe(true)
        expect(result).toMatchObject({ works: 1, authors: 1, tags: 1, links: 1 })
        expect(result.bytes).toBeGreaterThan(0)

        // .pixdb 就是标准 SQLite：直接打开核对 meta、表行与本地映射。
        const exported = new DatabaseSync(result.path)
        try {
            const meta = new Map(
                (
                    exported.prepare('SELECT key, value FROM meta').all() as unknown as {
                        key: string
                        value: string
                    }[]
                ).map((row) => [row.key, row.value]),
            )
            expect(meta.get('format')).toBe('picturex-pixiv-db')
            expect(meta.get('version')).toBe('2')
            expect(JSON.parse(meta.get('counts') ?? '{}')).toMatchObject({
                pixiv_illusts: 1,
                pixiv_links: 1,
            })
            const work = exported
                .prepare(
                    `SELECT title, x_restrict, series_id, series_order, has_local_ever
                     FROM pixiv_illusts WHERE id = '601'`,
                )
                .get() as {
                title: string
                x_restrict: number
                series_id: string
                series_order: number
                has_local_ever: number
            }
            expect(work).toMatchObject({
                title: '导出作品',
                x_restrict: 1,
                series_id: '900',
                series_order: 1,
                has_local_ever: 1,
            })
            const link = exported
                .prepare('SELECT album_id, asset_seq, illust_id, page_index FROM pixiv_links')
                .get() as {
                album_id: string
                asset_seq: number
                illust_id: string
                page_index: number
            }
            expect(link).toEqual({
                album_id: albumId,
                asset_seq: 1,
                illust_id: '601',
                page_index: 0,
            })
        } finally {
            exported.close()
        }
    })
})

describe('作者/标签不再有 2000 上限', () => {
    it('2105 个作者与标签可通过 keyset 分页全部翻完，total 取完整去重计数', () => {
        const db = createFixture()
        const count = 2105
        db.transaction(() => {
            for (let index = 0; index < count; index += 1) {
                insertWork(db, {
                    id: String(10_000 + index),
                    title: `作品 ${String(index)}`,
                    userName: `作者 ${String(index)}`,
                    userId: String(500_000 + index),
                    tags: [`标签-${String(index)}`],
                    fetchedAt: 1000 + index,
                })
            }
        })

        const authorIds = new Set<string>()
        let authorCursor: string | undefined
        let authorTotal = -1
        for (let round = 0; round < 30; round += 1) {
            const page = listPixivAuthors(db, {
                limit: 200,
                ...(authorCursor === undefined ? {} : { cursor: authorCursor }),
            })
            if (authorTotal < 0) {
                authorTotal = page.total
            }
            for (const item of page.items) {
                authorIds.add(item.userId)
            }
            if (page.nextCursor === null) {
                break
            }
            authorCursor = page.nextCursor
        }
        expect(authorTotal).toBe(count)
        expect(authorIds.size).toBe(count)

        const tagNames = new Set<string>()
        let tagCursor: string | undefined
        let tagTotal = -1
        for (let round = 0; round < 30; round += 1) {
            const page = listPixivTags(db, {
                limit: 200,
                ...(tagCursor === undefined ? {} : { cursor: tagCursor }),
            })
            if (tagTotal < 0) {
                tagTotal = page.total
            }
            for (const item of page.items) {
                tagNames.add(item.tag)
            }
            if (page.nextCursor === null) {
                break
            }
            tagCursor = page.nextCursor
        }
        expect(tagTotal).toBe(count)
        expect(tagNames.size).toBe(count)
    })
})

describe('本地封面失效后的远程回退', () => {
    it('pageUrls 缺失时按 _p0_ 改写出每页自己的方形缩略图', () => {
        const db = createFixture()
        insertWork(db, {
            id: '901',
            title: '多页',
            pageCount: 3,
            thumbUrl: 'https://i.pximg.net/img-master/901_p0_square1200.jpg',
        })
        // 模拟早期缓存只有封面、没有分页原图地址。
        db.prepare('UPDATE pixiv_illusts SET page_urls_json = ? WHERE id = ?').run('[]', '901')

        const detail = readPixivWorkDetail(db, '901')
        expect(detail).not.toBeNull()
        expect(detail?.pages.map((page) => page.remoteThumbUrl)).toEqual([
            'https://i.pximg.net/img-master/901_p0_square1200.jpg',
            'https://i.pximg.net/img-master/901_p1_square1200.jpg',
            'https://i.pximg.net/img-master/901_p2_square1200.jpg',
        ])
        // 第 2 页起不能再拿第 1 页方图顶替。
        expect(detail?.pages[1]?.thumbUrl).toBe(
            'https://i.pximg.net/img-master/901_p1_square1200.jpg',
        )
        // 契约校验：新增字段可被 schema 接受。
        expect(pixivWorkDetailSchema.safeParse(detail).success).toBe(true)
    })

    it('作者汇总同时返回本地封面与远程地址', () => {
        const db = createFixture()
        insertWork(db, { id: '902', title: '作品', userName: '作者', userId: '77' })
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, cover_url)
             VALUES ('77', '作者', 'https://i.pximg.net/avatar.jpg', 'https://i.pximg.net/cover.jpg')`,
        ).run()
        const page = listPixivAuthors(db, { limit: 10 })
        expect(page.items[0]).toMatchObject({
            avatarUrl: 'https://i.pximg.net/avatar.jpg',
            coverRemoteUrl: 'https://i.pximg.net/cover.jpg',
            coverThumbUrl: 'https://i.pximg.net/cover.jpg',
        })
        expect(pixivAuthorPageSchema.safeParse(page).success).toBe(true)
    })
})

describe('R-18 过滤', () => {
    it('默认隐藏分级作品，允许后与总数一起回来', () => {
        const db = createFixture()
        insertWork(db, { id: '701', title: '全年龄' })
        insertWork(db, { id: '702', title: '限制级' })
        db.prepare('UPDATE pixiv_illusts SET x_restrict = 1 WHERE id = ?').run('702')

        const hidden = listPixivWorks(db, { limit: 20, sort: 'updated', direction: 'desc' })
        expect(hidden.items.map((item) => item.illustId)).toEqual(['701'])
        expect(hidden.total).toBe(1)

        const shown = listPixivWorks(
            db,
            { limit: 20, sort: 'updated', direction: 'desc' },
            { allowR18: true },
        )
        expect(shown.items.map((item) => item.illustId).sort()).toEqual(['701', '702'])
        expect(shown.total).toBe(2)
    })
})

describe('总览口径与本地过滤', () => {
    it('本地口径按本地库全部记录统计，不要求已下载文件', () => {
        const db = createFixture()
        insertWork(db, {
            id: '1001',
            title: '本地一',
            userId: '1',
            userName: '作者一',
            tags: ['风景'],
            localEver: true,
        })
        insertWork(db, {
            id: '1002',
            title: '在线一',
            userId: '1',
            userName: '作者一',
            tags: ['风景', '在线'],
        })
        insertWork(db, {
            id: '1003',
            title: '本地二',
            userId: '2',
            userName: '作者二',
            tags: ['人物'],
            localEver: true,
        })
        insertWork(db, {
            id: '1004',
            title: '在线二',
            userId: '3',
            userName: '作者三',
            tags: ['在线'],
        })

        expect(readPixivOverview(db)).toEqual({
            works: { local: 4, total: 4 },
            images: { local: 0, total: 0 },
            authors: { local: 3, total: 3 },
            tags: { local: 3, total: 3 },
        })
    })

    it('相册里还没关联的作品计入「全部」，已关联资产计入图片口径', () => {
        const db = createFixture()
        insertWork(db, { id: '130001', title: '本地', localEver: true })
        // 已关联：1 张图算本地。
        insertAsset(db, albumId, 1, '130001_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '130001', 0)
        // 未关联：两个分P 属于同一件从没拉到过详情的新作品。
        insertAsset(db, albumId, 2, '130002_p0.jpg')
        insertAsset(db, albumId, 3, '130002_p1.jpg')
        // 普通照片不进 Pixiv 口径。
        insertAsset(db, albumId, 4, 'IMG_0001.jpg')

        const overview = readPixivOverview(db)
        expect(overview.works).toEqual({ local: 1, total: 2 })
        expect(overview.images).toEqual({ local: 1, total: 3 })
    })

    it('异步总览与标签分页走只读查询执行器时口径与同步版本一致', async () => {
        const db = createFixture()
        insertWork(db, {
            id: '1001',
            title: '本地一',
            userId: '1',
            userName: '作者一',
            tags: ['风景', '人物'],
            localEver: true,
        })
        insertWork(db, {
            id: '1002',
            title: '本地二',
            userId: '2',
            userName: '作者二',
            tags: ['风景'],
            localEver: true,
        })
        insertAsset(db, albumId, 1, '1001_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '1001', 0)
        const readQuery = async (sql: string, args?: (string | number)[]): Promise<unknown[]> =>
            db.prepare(sql).all(...(args ?? [])) as unknown as unknown[]

        await expect(readPixivOverviewAsync(db, readQuery)).resolves.toEqual(readPixivOverview(db))
        await expect(listPixivTagsAsync({ limit: 10, offset: 0 }, readQuery)).resolves.toEqual(
            listPixivTags(db, { limit: 10, offset: 0 }),
        )
    })

    it('localOnly 只返回本地存在过的作品，总数与筛选一致', () => {
        const db = createFixture()
        insertWork(db, { id: '1101', title: '本地', localEver: true })
        insertWork(db, { id: '1102', title: '在线' })
        insertWork(db, { id: '1103', title: '本地二', localEver: true })

        const page = listPixivWorks(db, {
            limit: 20,
            localOnly: true,
            sort: 'updated',
            direction: 'desc',
        })
        expect(page.items.map((item) => item.illustId)).toEqual(['1103', '1101'])
        expect(page.total).toBe(2)

        const all = listPixivWorks(db, { limit: 20, sort: 'updated', direction: 'desc' })
        expect(all.total).toBe(3)
    })

    it('删除本地链接后仍计入本地口径，作品不出现在全量之外的筛选里', () => {
        const db = createFixture()
        insertWork(db, { id: '1201', title: '已删除', localEver: true })
        insertAsset(db, albumId, 1, '1201_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '1201', 0)
        db.prepare('DELETE FROM pixiv_links WHERE illust_id = ?').run('1201')

        expect(readPixivOverview(db).works).toEqual({ local: 1, total: 1 })
        const page = listPixivWorks(db, {
            limit: 20,
            localOnly: true,
            sort: 'updated',
            direction: 'desc',
        })
        expect(page.items.map((item) => item.illustId)).toEqual(['1201'])
        expect(page.items[0]?.localPages).toBe(0)
    })

    it('作者与标签支持 offset 跳转，总数保持完整', () => {
        const db = createFixture()
        for (let index = 0; index < 5; index += 1) {
            insertWork(db, {
                id: String(1300 + index),
                title: '作品 ' + String(index),
                userId: String(700 + index),
                userName: '作者 ' + String(index),
                tags: ['标签-' + String(index)],
                fetchedAt: 1000 + index,
            })
        }

        const authors = listPixivAuthors(db, { limit: 2, offset: 2 })
        expect(authors.items.map((item) => item.userId)).toEqual(['702', '701'])
        expect(authors.total).toBe(5)

        const tags = listPixivTags(db, { limit: 2, offset: 2 })
        expect(tags.items.map((item) => item.tag)).toEqual(['标签-2', '标签-1'])
        expect(tags.total).toBe(5)
    })
})
