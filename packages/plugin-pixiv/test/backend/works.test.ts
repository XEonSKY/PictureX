import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
} from '@picturex/contracts'
import { openPixivDatabase as openAppDatabase, type AppDatabase } from '../test-db.ts'
import { exportPixivData } from '../../src/backend/export.ts'
import { createPixivImageCache, pixivImageCacheKey } from '../../src/backend/image-cache.ts'
import {
    listPixivAuthors,
    listPixivTags,
    listPixivWorks,
    readPixivWorkDetail,
    refreshTagCovers,
} from '../../src/backend/works.ts'
import { readZipEntries, readZipEntry } from '@picturex/core/utils/zip.ts'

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
    },
): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?)`,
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

    it('标签汇总带译名与代表图，代表图取最新作品', () => {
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

        const page = listPixivTags(db, { limit: 60 })
        expect(() => pixivTagPageSchema.parse(page)).not.toThrow()
        const byTag = new Map(page.items.map((item) => [item.tag, item]))
        // 没有本地资产、也没有推荐图时只剩占位：不再拿作品的上游缩略图顶替。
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
            coverSource: 'placeholder',
            complete: false,
        })
    })

    it('标签代表图三级回退：本地最新图 → 已落盘推荐图 → 推荐图地址 → 占位', () => {
        const db = createFixture()
        // 三条作品分别带不同标签，便于把三种来源放在同一份列表里比对。
        insertWork(db, { id: '831', title: '有本地图', tags: ['本地'], fetchedAt: 1000 })
        insertWork(db, { id: '832', title: '只有推荐图', tags: ['远程'], fetchedAt: 1000 })
        insertWork(db, { id: '833', title: '什么都没有', tags: ['空'], fetchedAt: 1000 })
        insertAsset(db, albumId, 1, '831_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '831', 0)
        db.prepare(
            `INSERT INTO pixiv_tags (tag, translated_name, cover_url, cover_local_key, cover_fetched_at)
             VALUES (?, '', ?, ?, ?)`,
        ).run('远程', 'https://img/remote.jpg', 'abcdef0123456789abcdef0123456789', 4242)

        const view = {
            thumbUrl: (album: string, seq: number) => `thumb://${album}/${String(seq)}`,
            localUrl: (key: string) => `cache://${key}`,
        }
        const page = listPixivTags(db, { limit: 60 }, view)
        expect(() => pixivTagPageSchema.parse(page)).not.toThrow()
        const byTag = new Map(page.items.map((item) => [item.tag, item]))

        // 一级：本地最新资产，压过资料表里的推荐图。
        expect(byTag.get('本地')).toMatchObject({
            coverLocalUrl: `thumb://${albumId}/1`,
            coverSource: 'local',
        })
        // 二级：已落盘的推荐图走签名地址。
        expect(byTag.get('远程')).toMatchObject({
            coverLocalUrl: 'cache://abcdef0123456789abcdef0123456789',
            coverRemoteUrl: 'https://img/remote.jpg',
            coverSource: 'local',
            coverFetchedAt: 4242,
            complete: true,
        })
        // 三级与占位：没有本地图与落盘键时回退上游地址，什么都没有则占位。
        db.prepare('UPDATE pixiv_tags SET cover_local_key = NULL WHERE tag = ?').run('远程')
        const remoteOnly = listPixivTags(db, { limit: 60 }, view)
        expect(remoteOnly.items.find((item) => item.tag === '远程')).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: 'https://img/remote.jpg',
            coverSource: 'remote',
        })
        expect(byTag.get('空')).toMatchObject({
            coverLocalUrl: null,
            coverRemoteUrl: null,
            coverSource: 'placeholder',
        })
    })

    it('标签本地代表图取最新作品的有效资产，回收站里的资产不参与', () => {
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
        }
        const tag = listPixivTags(db, { limit: 60 }, view).items.find((item) => item.tag === '风景')
        expect(tag).toMatchObject({ coverLocalUrl: `thumb://${albumId}/2`, coverSource: 'local' })
        // 同一作品多页时取最早登记的那一页，语义与作品封面的 firstLocal 一致。
        insertAsset(db, albumId, 3, '842_p1.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 3, '842', 1)
        expect(
            listPixivTags(db, { limit: 60 }, view).items.find((item) => item.tag === '风景'),
        ).toMatchObject({ coverLocalUrl: `thumb://${albumId}/2` })
    })

    it('最新作品没有任何本地资产时，本地代表图为空而不越级取旧作品', () => {
        const db = createFixture()
        insertWork(db, { id: '845', title: '有本地图', tags: ['风景'], fetchedAt: 1000 })
        insertWork(db, { id: '846', title: '最新但无图', tags: ['风景'], fetchedAt: 2000 })
        insertAsset(db, albumId, 1, '845_p0.jpg')
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 1, '845', 0)

        const view = {
            thumbUrl: (album: string, seq: number) => `thumb://${album}/${String(seq)}`,
        }
        const tag = listPixivTags(db, { limit: 60 }, view).items.find((item) => item.tag === '风景')
        // 语义与旧实现一致：代表图绑定「最新作品」，它没有本地图就交给推荐图。
        expect(tag).toMatchObject({ coverLocalUrl: null, coverSource: 'placeholder' })

        // 该作品全部分页进回收站后，最新作品的本地图为空，同样不向下越级。
        db.prepare(
            "INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key, filename, ext, mime, kind, added_at) VALUES (?, 2, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', ?)",
        ).run(
            albumId,
            '00000002',
            '00000001',
            `00000001-${albumId}-00000002`,
            'media/846_p0.jpg',
            '846_p0.jpg',
            2,
        )
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, 2, '846', 0)
        expect(
            listPixivTags(db, { limit: 60 }, view).items.find((item) => item.tag === '风景'),
        ).toMatchObject({ coverLocalUrl: `thumb://${albumId}/2` })
        db.prepare('UPDATE assets SET deleted_at = 1 WHERE seq = 2').run()
        expect(
            listPixivTags(db, { limit: 60 }, view).items.find((item) => item.tag === '风景'),
        ).toMatchObject({ coverLocalUrl: null })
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

    it('补全推荐图：按 date_desc 取首条方图落盘并写回 cover_local_key', async () => {
        const db = createFixture()
        insertWork(db, { id: '861', title: 'R1', tags: ['推荐'] })
        const cacheDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-tagcover-'))
        const dirs: string[] = [cacheDir]
        const requests: { word: string; order?: string }[] = []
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
            now: () => 5000,
            client: {
                searchIllust: async (options) => {
                    requests.push({ word: options.word, order: options.order })
                    return {
                        illusts: [
                            {
                                id: '9001',
                                title: '推荐图',
                                userName: '画师',
                                userId: '7',
                                authorAvatarUrl: null,
                                pageCount: 1,
                                urls: [],
                                thumbUrl: 'https://i.pximg.net/cover.jpg',
                                tags: [],
                                translatedTags: [],
                                isUgoira: false,
                            },
                        ],
                        nextOffset: null,
                        tagTranslations: [],
                    }
                },
            },
        })

        expect(result).toEqual({ fetched: 1, skipped: 0, failed: 0 })
        expect(requests).toEqual([{ word: '推荐', order: 'date_desc' }])
        const row = db
            .prepare(
                'SELECT cover_url, cover_local_key, cover_fetched_at FROM pixiv_tags WHERE tag = ?',
            )
            .get('推荐') as { cover_url: string; cover_local_key: string; cover_fetched_at: number }
        expect(row.cover_url).toBe('https://i.pximg.net/cover.jpg')
        expect(row.cover_local_key).toBe(pixivImageCacheKey('https://i.pximg.net/cover.jpg'))
        expect(row.cover_fetched_at).toBe(5000)
        // 7 天内再次请求直接跳过，不打上游。
        const again = await refreshTagCovers({
            database: db,
            cache,
            tags: ['推荐'],
            now: () => 5000 + 6 * 24 * 60 * 60 * 1000,
            client: {
                searchIllust: async () => {
                    throw new Error('不应重新搜索')
                },
            },
        })
        expect(again).toEqual({ fetched: 0, skipped: 1, failed: 0 })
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
    it('导出 zip 含全部 JSON 条目且计数与内容一致', async () => {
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
        // 带系列与分级，用于核对导出清单与系列文件。
        db.prepare(
            `UPDATE pixiv_illusts
             SET series_id = '900', series_title = '连载', series_order = 1, x_restrict = 1
             WHERE id = '601'`,
        ).run()

        const result = exportPixivData(db, dataDir as string)
        expect(() => pixivExportResultSchema.parse(result)).not.toThrow()
        expect(result.path).toContain(join('exports'))
        expect(result).toMatchObject({ works: 1, authors: 1, tags: 1 })
        expect(result.bytes).toBeGreaterThan(0)

        const zip = new Uint8Array(readFileSync(result.path))
        const entries = readZipEntries(zip)
        expect(entries.map((entry) => entry.name)).toEqual([
            'pixiv.sqlite',
            'manifest.json',
            'series/900.json',
            'README.txt',
        ])
        const byName = new Map(entries.map((entry) => [entry.name, entry]))
        const readText = (name: string): string =>
            new TextDecoder().decode(readZipEntry(zip, byName.get(name)!))
        const databaseEntry = byName.get('pixiv.sqlite')!
        expect(readZipEntry(zip, databaseEntry).subarray(0, 16).toString('utf8')).toContain(
            'SQLite',
        )
        expect(readText('README.txt')).toContain('manifest.json')

        // manifest.json 带分级、系列与本地页映射；series/900.json 按系列汇总。
        const manifest = JSON.parse(readText('manifest.json')) as {
            format: string
            version: number
            counts: { works: number }
            works: {
                illustId: string
                xRestrict: number
                seriesId: string | null
                seriesOrder: number | null
                pages: { pageIndex: number; seq: number | null; albumId: string | null }[]
            }[]
        }
        expect(manifest.format).toBe('picturex-pixiv-manifest')
        expect(manifest.version).toBe(1)
        expect(manifest.counts.works).toBe(1)
        expect(manifest.works[0]).toMatchObject({
            illustId: '601',
            xRestrict: 1,
            seriesId: '900',
            seriesOrder: 1,
        })
        expect(manifest.works[0]!.pages[0]).toMatchObject({ pageIndex: 1, seq: 1, albumId })
        const series = JSON.parse(readText('series/900.json')) as {
            format: string
            id: string
            title: string
            works: { illustId: string }[]
        }
        expect(series).toMatchObject({ format: 'picturex-pixiv-series', id: '900', title: '连载' })
        expect(series.works.map((work) => work.illustId)).toEqual(['601'])

        // 导出包只保留 SQLite：直接打开数据库核对计数与作品页映射。
        const databasePath = join(dataDir as string, 'export-check.sqlite')
        writeFileSync(databasePath, readZipEntry(zip, databaseEntry))
        const exported = new DatabaseSync(databasePath)
        try {
            const version = exported
                .prepare("SELECT value FROM meta WHERE key = 'version'")
                .get() as { value: string } | undefined
            expect(Number(version?.value)).toBe(1)
            const works = (
                exported
                    .prepare("SELECT json FROM payload WHERE kind = 'works' ORDER BY ordinal")
                    .all() as unknown as { json: string }[]
            ).map(
                (row) =>
                    JSON.parse(row.json) as {
                        illustId: string
                        localPages: number
                        assetCount: number
                        pages: { pageIndex: number; seq: number | null; albumId: string | null }[]
                    },
            )
            expect(works[0]).toMatchObject({ illustId: '601', localPages: 1, assetCount: 1 })
            expect(works[0]!.pages[0]).toMatchObject({ pageIndex: 1, seq: 1, albumId })
            const links = (
                exported
                    .prepare("SELECT json FROM payload WHERE kind = 'links' ORDER BY ordinal")
                    .all() as unknown as { json: string }[]
            ).map((row) => JSON.parse(row.json) as unknown)
            expect(links).toEqual([{ albumId, seq: 1, illustId: '601', pageIndex: 0 }])
            const tags = (
                exported
                    .prepare("SELECT json FROM payload WHERE kind = 'tags' ORDER BY ordinal")
                    .all() as unknown as { json: string }[]
            ).map((row) => JSON.parse(row.json) as { tag: string; works: number })
            expect(tags[0]).toMatchObject({ tag: '風景', works: 1 })
        } finally {
            exported.close()
            rmSync(databasePath, { force: true })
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
