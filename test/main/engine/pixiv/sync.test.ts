import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { applyAssetTags } from '../../../../src/main/data/tags'
import { sleepAbortable } from '../../../../src/main/data/util'
import type { PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import {
    clearPixivCredentials,
    readPixivCredentials,
    savePixivCredentials,
} from '../../../../src/main/domain/pixiv/credentials.ts'
import { PixivClient } from '../../../../src/main/domain/pixiv/client.ts'
import { repairPixivData } from '../../../../src/main/domain/pixiv/repair.ts'
import { syncAlbumPixiv } from '../../../../src/main/domain/pixiv/sync.ts'

/** 测试相册 ID。 */
const albumId = '0123456789ab'

let dataDir: string | undefined
let database: AppDatabase | undefined

/**
 * 构造插画详情。
 *
 * @param id 插画 ID
 * @param overrides 覆盖字段
 * @returns 插画详情
 */
function makeDetail(id: string, overrides: Partial<PixivIllustDetail> = {}): PixivIllustDetail {
    return {
        id,
        title: '海边',
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount: 3,
        urls: [`https://img/${id}_p0.jpg`, `https://img/${id}_p1.jpg`, `https://img/${id}_p2.jpg`],
        thumbUrl: `https://img/${id}_square.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
        ...overrides,
    }
}

/**
 * 创建临时数据目录、数据库与带插画 ID 的资产行。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-sync-'))
    database = openAppDatabase(join(dataDir, 'app.db'))
    database
        .prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)')
        .run(albumId, join(dataDir, 'album'), '测试相册', 1)
    const insertAsset = database.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    insertAsset.run(
        albumId,
        2,
        '00000002',
        '00000001',
        '00000001-0123456789ab-00000002',
        'media/123456_p0.jpg',
        '123456_p0.jpg',
        'jpg',
        'image/jpeg',
        'image',
        2000,
    )
    insertAsset.run(
        albumId,
        3,
        '00000003',
        '00000001',
        '00000001-0123456789ab-00000003',
        'media/123456_p2.jpg',
        '123456_p2.jpg',
        'jpg',
        'image/jpeg',
        'image',
        3000,
    )
    insertAsset.run(
        albumId,
        1,
        '00000001',
        '00000001',
        '00000001-0123456789ab-00000001',
        'media/abc.png',
        'abc.png',
        'png',
        'image/png',
        'image',
        1000,
    )
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return database
}

/**
 * 插入若干带 Pixiv 文件名的合成资产。
 *
 * @param db 应用数据库
 * @param count 资产数量
 * @returns 插入的资产序号，按插入顺序排列
 */
function insertSyntheticAssets(db: AppDatabase, count: number): number[] {
    const insert = db.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const seqs: number[] = []
    for (let index = 0; index < count; index += 1) {
        const seq = 20 + index
        insert.run(
            albumId,
            seq,
            index.toString(16).padStart(8, '0'),
            '00000001',
            `00000001-0123456789ab-${seq.toString(16).padStart(8, '0')}`,
            `media/9000${String(index)}_p0.jpg`,
            `9000${String(index)}_p0.jpg`,
            'jpg',
            'image/jpeg',
            'image',
            10_000 + index,
        )
        seqs.push(seq)
    }
    return seqs
}

/**
 * 清空夹具自带资产，便于用合成资产精确控制处理数量与顺序。
 *
 * @param db 应用数据库
 * @returns 无
 */
function clearFixtureAssets(db: AppDatabase): void {
    db.prepare('DELETE FROM assets WHERE album_id = ?').run(albumId)
}

/**
 * 读取本地作品缓存行。
 *
 * @param db 应用数据库
 * @param illustId 插画 ID
 * @returns 作品行，缺失时为 undefined
 */
function readWork(db: AppDatabase, illustId: string): Record<string, unknown> | undefined {
    return db
        .prepare(
            `SELECT title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status
             FROM pixiv_illusts WHERE id = ?`,
        )
        .get(illustId) as Record<string, unknown> | undefined
}

/**
 * 写入一份完整的本地作品缓存（作者、标签、分页地址齐全）。
 *
 * @param db 应用数据库
 * @param illustId 插画 ID
 * @param pageCount 本地记录的页数，默认 1 页（与相册里已有的一页对应，避免被判成缺页）
 * @returns 无
 */
function insertCompleteWork(db: AppDatabase, illustId: string, pageCount = 1): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?)`,
    ).run(
        illustId,
        '本地标题',
        '本地作者',
        '77',
        pageCount,
        `https://img/${illustId}_square.jpg`,
        '["風景"]',
        '["风景"]',
        JSON.stringify([`https://img/${illustId}_p0.jpg`]),
        Date.now(),
        Date.now(),
    )
}

/**
 * 读取资产已绑定的标签名。
 *
 * @param db 应用数据库
 * @param seq 资产序号
 * @returns 标签名，按名称升序
 */
function readAssetTagNames(db: AppDatabase, seq: number): string[] {
    const rows = db
        .prepare(
            `SELECT g.name FROM asset_tags AS link
             JOIN global_tags AS g ON g.id = link.tag_id
             WHERE link.album_id = ? AND link.asset_seq = ?
             ORDER BY g.name ASC`,
        )
        .all(albumId, seq) as unknown as { name: string }[]
    return rows.map((row) => row.name)
}

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('Pixiv 同步', () => {
    it('中断后从断点续跑，不重扫已处理过的作品', async () => {
        const db = createFixture()
        // 再放一件更新的作品，让它排在本轮队首。
        db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            albumId,
            4,
            '00000004',
            '00000001',
            '00000001-0123456789ab-00000004',
            'media/654321_p0.jpg',
            '654321_p0.jpg',
            'jpg',
            'image/jpeg',
            'image',
            5000,
        )
        const controller = new AbortController()
        const firstRun: string[] = []
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            signal: controller.signal,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    firstRun.push(id)
                    controller.abort()
                    return makeDetail(id)
                },
            }),
        })
        expect(firstRun).toEqual(['654321'])

        const checkpoint = db
            .prepare('SELECT added_at, seq FROM pixiv_sync_checkpoints WHERE album_id = ?')
            .get(albumId) as { added_at: number; seq: number } | undefined
        expect(checkpoint).toEqual({ added_at: 5000, seq: 4 })

        const secondRun: string[] = []
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    secondRun.push(id)
                    return makeDetail(id)
                },
            }),
        })
        // 断点之前的 654321 不再重扫；整轮扫完后游标清空。
        expect(secondRun).toEqual(['123456'])
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM pixiv_sync_checkpoints WHERE album_id = ?')
                .get(albumId),
        ).toEqual({ n: 0 })
    })

    it('批次中途中断时从最近处理位置续跑，不重扫已处理资产', async () => {
        const db = createFixture()
        // 只保留本用例自己造的行，确保数量和顺序可预测。
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq IN (1, 2, 3)').run(albumId)
        const insertAsset = db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        db.transaction(() => {
            for (let index = 0; index < 30; index += 1) {
                const seq = 3000 + index
                const illustId = String(900000 + index)
                const hex = seq.toString(16).padStart(8, '0')
                insertAsset.run(
                    albumId,
                    seq,
                    hex,
                    '00000001',
                    `00000001-${albumId}-${hex}`,
                    `media/${illustId}.jpg`,
                    `${illustId}.jpg`,
                    'jpg',
                    'image/jpeg',
                    'image',
                    30_000 + index,
                )
            }
        })

        const controller = new AbortController()
        const firstRun: string[] = []
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            signal: controller.signal,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    firstRun.push(id)
                    // 第 25 条请求中途取消：前面 24 条已处理，当前条目也已返回。
                    if (firstRun.length === 25) {
                        controller.abort()
                    }
                    return makeDetail(id)
                },
            }),
        })
        expect(firstRun).toHaveLength(25)
        const checkpoint = db
            .prepare('SELECT seq FROM pixiv_sync_checkpoints WHERE album_id = ?')
            .get(albumId) as { seq: number } | undefined
        expect(checkpoint?.seq).toBe(3005)

        const secondRun: string[] = []
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    secondRun.push(id)
                    return makeDetail(id)
                },
            }),
        })
        // 断点之后的 5 条继续处理，已处理过的作品一次都不再请求。
        expect(secondRun).toHaveLength(5)
        expect(secondRun.every((id) => !firstRun.includes(id))).toBe(true)
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM pixiv_sync_checkpoints WHERE album_id = ?')
                .get(albumId),
        ).toEqual({ n: 0 })
    })

    it('按文件名关联插画并补全标签', async () => {
        const db = createFixture()
        const requested: string[] = []
        let usedToken = ''

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: (accessToken) => {
                usedToken = accessToken
                return {
                    illustDetail: async (id) => {
                        requested.push(id)
                        return makeDetail(id)
                    },
                }
            },
        })

        expect(usedToken).toBe('access-token')
        expect(requested).toEqual(['123456'])
        expect(result).toEqual({
            linked: 2,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 1,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })

        const links = db
            .prepare(
                `SELECT asset_seq, illust_id, page_index FROM pixiv_links
                 WHERE album_id = ? ORDER BY asset_seq ASC`,
            )
            .all(albumId) as unknown as {
            asset_seq: number
            illust_id: string
            page_index: number
        }[]
        expect(links).toEqual([
            { asset_seq: 2, illust_id: '123456', page_index: 0 },
            { asset_seq: 3, illust_id: '123456', page_index: 2 },
        ])

        const tags = db
            .prepare(
                `SELECT t.name FROM asset_tags AS link
                 JOIN tags AS t ON t.album_id = link.album_id AND t.id = link.tag_id
                 WHERE link.album_id = ? AND link.asset_seq = ?
                 ORDER BY t.name ASC`,
            )
            .all(albumId, 2) as unknown as { name: string }[]
        expect(tags.map((row) => row.name)).toEqual(['風景', '风景'])

        expect(readPixivCredentials(dataDir as string)?.lastSyncAt).toEqual(expect.any(Number))
    })

    it('把作品信息与分页原图写入本地缓存', async () => {
        const db = createFixture()

        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => makeDetail(id),
            }),
        })

        const work = readWork(db, '123456')
        expect(work).toMatchObject({
            title: '海边',
            user_name: '画师',
            user_id: '77',
            page_count: 3,
            thumb_url: 'https://img/123456_square.jpg',
            is_ugoira: 0,
            status: 'ok',
        })
        expect(JSON.parse(String(work?.page_urls_json))).toEqual([
            'https://img/123456_p0.jpg',
            'https://img/123456_p1.jpg',
            'https://img/123456_p2.jpg',
        ])
        expect(JSON.parse(String(work?.tags_json))).toEqual(['風景'])
        expect(JSON.parse(String(work?.translated_tags_json))).toEqual(['风景'])
        expect(Number(work?.fetched_at)).toBeGreaterThan(0)
    })

    it('同作品多页只请求一次详情、只 UPSERT 一次', async () => {
        const db = createFixture()
        const requested: string[] = []
        const upsertSql: string[] = []
        const originalPrepare = db.prepare
        db.prepare = (sql: string) => {
            if (sql.includes('INSERT INTO pixiv_illusts')) {
                upsertSql.push(sql)
            }
            return originalPrepare(sql)
        }

        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        expect(requested).toEqual(['123456'])
        expect(upsertSql).toHaveLength(1)
        const rows = db
            .prepare('SELECT id FROM pixiv_illusts WHERE id = ?')
            .all('123456') as unknown as { id: string }[]
        expect(rows).toHaveLength(1)
    })

    it('404 写入 missing 且不再重复挑选', async () => {
        const db = createFixture()
        const requested: string[] = []
        const factory = () => ({
            illustDetail: async (id: string): Promise<PixivIllustDetail> => {
                requested.push(id)
                throw new AppError('NOT_FOUND', 'Pixiv 作品不存在或已删除')
            },
        })

        const first = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: factory,
        })
        expect(first).toEqual({
            linked: 0,
            missing: 2,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 0,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })
        expect(requested).toEqual(['123456'])
        expect(readWork(db, '123456')?.status).toBe('missing')
        // 404 后为两个分P 都补上占位链接：之后资产表里这两个资产不再进入待同步集合。
        const links = db
            .prepare(
                'SELECT COUNT(*) AS total FROM pixiv_links WHERE album_id = ? AND illust_id = ?',
            )
            .get(albumId, '123456') as { total: number }
        expect(links.total).toBe(2)

        const second = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: factory,
        })
        expect(second).toEqual({
            linked: 0,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 0,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })
        // 第二轮：已标记 missing 的作品退出待同步集合，完全不再请求上游。
        expect(requested).toEqual(['123456'])
    })

    it('旧数据里已标记 missing 但还没有占位链接的资产：只补链接与计数，不再请求上游', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, fetched_at, status, updated_at)
             VALUES (?, '', '', 0, ?, 'missing', ?)`,
        ).run('123456', Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000))
        const requested: string[] = []
        const clientFactory = () => ({
            illustDetail: async (id: string): Promise<PixivIllustDetail> => {
                requested.push(id)
                return makeDetail(id)
            },
        })

        const first = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory,
        })
        expect(first).toMatchObject({ linked: 0, missing: 2, failed: 0, fetched: 0 })
        expect(requested).toEqual([])
        const links = db
            .prepare(
                'SELECT COUNT(*) AS total FROM pixiv_links WHERE album_id = ? AND illust_id = ?',
            )
            .get(albumId, '123456') as { total: number }
        expect(links.total).toBe(2)

        const second = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory,
        })
        expect(second).toMatchObject({ linked: 0, missing: 0, failed: 0, fetched: 0 })
        expect(requested).toEqual([])
    })

    it('已有链接但缓存缺失的资产会被重新补抓', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 0)
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
        ).run('123456', '旧标题', '旧作者', 1, 1)
        const requested: string[] = []

        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id, { title: '新标题' })
                },
            }),
        })

        expect(requested).toEqual(['123456'])
        expect(readWork(db, '123456')).toMatchObject({ title: '新标题', status: 'ok' })
    })

    it('老数据的分页地址是空数组时会重新补抓', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 0)
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, page_count, tags_json, page_urls_json, fetched_at, status,
                updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?)`,
        ).run('123456', '旧标题', '旧作者', 3, '[]', '[]', Date.now(), Date.now())
        const requested: string[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        expect(requested).toEqual(['123456'])
        expect(result).toEqual({
            linked: 1,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 1,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })
        expect(JSON.parse(String(readWork(db, '123456')?.page_urls_json))).toHaveLength(3)
    })

    it('本地已缓存作者与标签时完全不请求上游', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?)`,
        ).run(
            '123456',
            '本地标题',
            '本地作者',
            '77',
            3,
            'https://img/123456_square.jpg',
            '["風景"]',
            '["风景"]',
            '["https://img/123456_p0.jpg"]',
            Date.now(),
            Date.now(),
        )
        let requests = 0

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2, 3],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requests += 1
                    return makeDetail(id)
                },
            }),
        })

        // 作者与标签都在本地：一次上游详情都不该发。
        expect(requests).toBe(0)
        expect(result).toMatchObject({
            linked: 2,
            missing: 0,
            failed: 0,
            fromCache: 1,
            fetched: 0,
            downloaded: 0,
        })

        const link = db
            .prepare('SELECT illust_id FROM pixiv_links WHERE album_id = ? AND asset_seq = ?')
            .get(albumId, 2) as { illust_id: string }
        expect(link.illust_id).toBe('123456')

        const tags = db
            .prepare(
                `SELECT t.name FROM asset_tags AS link
                 JOIN tags AS t ON t.album_id = link.album_id AND t.id = link.tag_id
                 WHERE link.album_id = ? AND link.asset_seq = ?
                 ORDER BY t.name ASC`,
            )
            .all(albumId, 2) as unknown as { name: string }[]
        expect(tags.map((row) => row.name)).toEqual(['風景', '风景'])
        // 缓存命中不回写 fetched_at，避免本地缓存被反复刷新成「刚拉过」。
        expect(readWork(db, '123456')?.title).toBe('本地标题')
    })

    it('收藏资料库写入的行缺少作者 ID 时仍会请求上游补全', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, page_count, tags_json, fetched_at, status, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'ok', ?)`,
        ).run('123456', '资料库标题', '资料库作者', 3, '["風景"]', Date.now(), Date.now())
        const requested: string[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        expect(requested).toEqual(['123456'])
        expect(result).toMatchObject({ linked: 1, fromCache: 0, fetched: 1 })
        expect(readWork(db, '123456')).toMatchObject({ user_id: '77', status: 'ok' })
    })

    it('分P 地址齐全但作者 ID 为空的历史行仍会补抓详情', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 0)
        // 收藏资料库早期写入的行：分P 地址与抓取时间都齐全，只缺作者 ID。
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, page_count, tags_json, page_urls_json, fetched_at, status,
                updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?)`,
        ).run(
            '123456',
            '资料库标题',
            '资料库作者',
            3,
            '["風景"]',
            JSON.stringify(['https://img/123456_p0.jpg']),
            Date.now(),
            Date.now(),
        )
        const requested: string[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        expect(requested).toEqual(['123456'])
        expect(result).toMatchObject({ linked: 1, fromCache: 0, fetched: 1 })
        expect(readWork(db, '123456')).toMatchObject({ user_id: '77', status: 'ok' })
    })

    it('缺少分页地址的陈旧缓存会在补抓时修复 page_index', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 0)

        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({
                illustDetail: async (id) => makeDetail(id),
            }),
        })

        const link = db
            .prepare('SELECT page_index FROM pixiv_links WHERE album_id = ? AND asset_seq = ?')
            .get(albumId, 2) as { page_index: number }
        expect(link.page_index).toBe(0)
        expect(readWork(db, '123456')).toMatchObject({ status: 'ok' })
    })

    it('已标记 missing 的作品过了旧新鲜窗口也不再进入全量同步（不再反复重试）', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 0)
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, page_count, page_urls_json, fetched_at, status, updated_at
             ) VALUES (?, '', '', 0, NULL, ?, 'missing', ?)`,
        ).run(
            '123456',
            Math.floor((Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000),
            Math.floor(Date.now() / 1000),
        )
        const requested: string[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        expect(requested).toEqual([])
        expect(result).toMatchObject({ linked: 0, missing: 0, failed: 0, fetched: 0 })
        expect(readWork(db, '123456')).toMatchObject({ status: 'missing' })
    })

    it('开始即报总数，逐条上报当前条目并在结束时归零', async () => {
        const db = createFixture()
        const progress: { done: number; total: number; current?: string | null }[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            onProgress: (value) =>
                progress.push({ done: value.done, total: value.total, current: value.current }),
            clientFactory: () => ({
                illustDetail: async (id) => makeDetail(id),
            }),
        })

        // 首帧必须已经知道总数，界面才不会长期停在 0 / 未知。
        expect(progress[0]).toEqual({ done: 0, total: 2, current: null })
        const currents = progress
            .map((value) => value.current)
            .filter((value): value is string => typeof value === 'string')
        // 每处理一个资产都要先上报它是什么：能识别作品号时用作品号，否则用文件名。
        expect(currents).toContain('123456')
        expect(progress.at(-1)).toMatchObject({ done: 2, total: 2 })
        expect(result).toMatchObject({ linked: 2, missing: 0, failed: 0 })
        expect(result.truncated).toBeUndefined()
        // 分母单调不减，已处理数永远不超过分母，最终两者相等。
        let previousTotal = 0
        for (const item of progress) {
            expect(item.total).toBeGreaterThanOrEqual(previousTotal)
            expect(item.done).toBeLessThanOrEqual(item.total)
            previousTotal = item.total
        }
        expect(progress.at(-1)?.done).toBe(progress.at(-1)?.total)
    })

    it('同一作品的多分P 在同一轮全部写入 pixiv_links，不被去重丢页', async () => {
        const db = createFixture()
        const insertAsset = db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        db.transaction(() => {
            for (let page = 1; page <= 5; page += 1) {
                insertAsset.run(
                    albumId,
                    900 + page,
                    (900 + page).toString(16).padStart(8, '0'),
                    'dev00001',
                    `dev00001-${albumId}-${String(900 + page)}`,
                    `p${String(page)}`,
                    `76543210_p${String(page)}.jpg`,
                    'jpg',
                    'image/jpeg',
                    'image',
                    Date.now(),
                )
            }
        })
        const requested: string[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            // 小批量迫使同一作品的分P 跨多个批次，验证游标不会把后续页留到下一轮。
            limit: 2,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })
        // 五页只解析出一件作品：详情只请求一次，但每个分P 都要在本轮写入链路。
        expect(requested.filter((id) => id === '76543210')).toHaveLength(1)
        expect(result.linked).toBe(7)
        const pages = db
            .prepare(
                `SELECT page_index FROM pixiv_links
                 WHERE album_id = ? AND illust_id = ? ORDER BY page_index ASC`,
            )
            .all(albumId, '76543210') as unknown as { page_index: number }[]
        // 新增的 p1..p5 五个分P 都必须在本轮落库，没有任何一页被推迟到下一轮。
        expect(pages.map((row) => row.page_index)).toEqual([1, 2, 3, 4, 5])
    })

    it('limit 只是单批大小：循环拉取直到没有待同步资产', async () => {
        const db = createFixture()
        // 再造 120 个资产，明显超过默认单批 100：只跑一轮的实现会漏掉后面这些。
        const insertAsset = db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        db.transaction(() => {
            for (let index = 0; index < 120; index += 1) {
                const seq = 1000 + index
                const illustId = String(800000 + index)
                const hex = seq.toString(16).padStart(8, '0')
                insertAsset.run(
                    albumId,
                    seq,
                    hex,
                    '00000001',
                    `00000001-${albumId}-${hex}`,
                    `media/${illustId}.jpg`,
                    `${illustId}.jpg`,
                    'jpg',
                    'image/jpeg',
                    'image',
                    10_000 + index,
                )
            }
        })

        const requested = new Set<string>()
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            limit: 7,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.add(id)
                    return makeDetail(id)
                },
            }),
        })

        // 120 个新作品 + 原有资产里的 123456
        expect(requested.size).toBe(121)
        expect(result).toMatchObject({ linked: 122, missing: 0, failed: 0 })
        const linked = db
            .prepare('SELECT COUNT(*) AS total FROM pixiv_links WHERE album_id = ?')
            .get(albumId) as { total: number }
        expect(linked.total).toBe(122)
    })

    it('超过 5000 条的相册在全量同步中一轮跑完，不出现 truncated', async () => {
        const db = createFixture()
        const insertAsset = db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        db.transaction(() => {
            for (let index = 0; index < 5001; index += 1) {
                const seq = 2000 + index
                const hex = seq.toString(16).padStart(8, '0')
                insertAsset.run(
                    albumId,
                    seq,
                    hex,
                    '00000001',
                    `00000001-${albumId}-${hex}`,
                    `media/${String(500000 + index)}_p0.png`,
                    `${String(500000 + index)}_p0.png`,
                    'png',
                    'image/png',
                    'image',
                    20_000 + index,
                )
            }
        })

        const progress: { done: number; total: number }[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            // 小批量制造多批循环，验证不会在 5000 条处提前收尾。
            limit: 500,
            downloadMissingPages: false,
            onProgress: (value) => progress.push({ done: value.done, total: value.total }),
            clientFactory: () => ({
                illustDetail: async () => {
                    throw new AppError('NOT_FOUND', 'Pixiv 作品不存在或已删除')
                },
            }),
        })

        // 文件名带作品号，上游 404 后全部计缺失；默认全量同步不再有 5000 条硬上限。
        expect(result.truncated).toBeUndefined()
        expect(result.missing).toBe(5003)
        expect(progress.at(-1)).toEqual({ done: 5003, total: 5003 })
    }, 30_000)

    it('本地已有作品整批跳过详情请求与写库，且只发一次批量查询', async () => {
        const db = createFixture()
        // 再加一件作品，验证两个作品同批命中时仍然只发一次 IN 查询。
        db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            albumId,
            4,
            '00000004',
            '00000001',
            '00000001-0123456789ab-00000004',
            'media/654321_p0.jpg',
            '654321_p0.jpg',
            'jpg',
            'image/jpeg',
            'image',
            4000,
        )
        // 只留两件有作品号的资产；显式开启过期刷新，缓存完整但仍会进待同步并被逐条判成干净跳过。
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq IN (1, 3)').run(albumId)
        for (const illustId of ['123456', '654321'] as const) {
            insertCompleteWork(db, illustId)
            db.prepare('UPDATE pixiv_illusts SET fetched_at = 0 WHERE id = ?').run(illustId)
        }
        // 本地媒体文件仍在：应走「干净跳过」，不写缺失标记。
        const mediaRoot = join(dataDir as string, 'album', 'media')
        mkdirSync(join(mediaRoot, 'media'), { recursive: true })
        writeFileSync(join(mediaRoot, '123456_p0.jpg'), 'x')
        writeFileSync(join(mediaRoot, '654321_p0.jpg'), 'x')

        let batchQueries = 0
        let upserts = 0
        const originalPrepare = db.prepare
        db.prepare = (sql: string) => {
            if (sql.includes('FROM pixiv_illusts WHERE id IN')) {
                batchQueries += 1
            }
            if (sql.includes('INSERT INTO pixiv_illusts')) {
                upserts += 1
            }
            return originalPrepare(sql)
        }
        const requested: string[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            refreshStale: true,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })
        db.prepare = originalPrepare

        // 两件作品都在本地：0 次详情请求、0 次作品表写入，整批只查一次。
        expect(requested).toEqual([])
        expect(upserts).toBe(0)
        expect(batchQueries).toBe(1)
        expect(result).toEqual({
            linked: 2,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 2,
            fetched: 0,
            skipped: 2,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })
        // 整批跳过不影响仍要关联的分P：另一页仍然照常写链接。
        expect(result.linked).toBe(2)
        const marks = db.prepare('SELECT COUNT(*) AS total FROM pixiv_marks').get() as {
            total: number
        }
        expect(marks.total).toBe(0)
    })

    it('记录存在但本地文件缺失时仍进待同步并被标记', async () => {
        const db = createFixture()
        insertCompleteWork(db, '123456')
        // 不创建相册媒体目录：记录完整但本地文件不在。
        const requested: string[] = []
        const logs: { message: string; meta?: unknown }[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            logger: {
                info: (message, meta) => logs.push({ message, ...(meta ? { meta } : {}) }),
                warn: () => {},
            },
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        // 缓存完整仍不发详情请求；资产照常关联（仍进待同步），工作级标记写入 pixiv_marks。
        expect(requested).toEqual([])
        expect(result).toMatchObject({
            linked: 2,
            missing: 0,
            fromCache: 1,
            fetched: 0,
            failed: 0,
            skipped: 0,
            // 两个分P 的媒体文件都不在，按资产逐个计数。
            fileMissing: 2,
        })
        const mark = db
            .prepare(
                'SELECT status, checked_at FROM pixiv_marks WHERE album_id = ? AND illust_id = ?',
            )
            .get(albumId, '123456') as { status: string; checked_at: number } | undefined
        expect(mark?.status).toBe('file-missing')
        expect(mark?.checked_at).toEqual(expect.any(Number))
        // 跳过量可观测：批级日志给出干净跳过与缺失标记两个计数。
        expect(logs.some((entry) => entry.message === 'Pixiv 同步本地缓存批量命中')).toBe(true)
    })

    it('已标记本地文件缺失的作品下一轮仍进待同步，不会因记录完整被跳过', async () => {
        const db = createFixture()
        insertCompleteWork(db, '123456')
        // 只留一个分P，避免「缺页」分支干扰本轮要验证的跳过语义。
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq = ?').run(albumId, 3)
        // 第一轮：媒体目录不存在，作品被标记为本地文件缺失。
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })
        expect(
            db
                .prepare('SELECT status FROM pixiv_marks WHERE album_id = ? AND illust_id = ?')
                .get(albumId, '123456'),
        ).toEqual({ status: 'file-missing' })

        // 第二轮：文件仍然缺失，资产必须再次出现并被标记，而不是被「整批跳过」吞掉。
        const second = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })
        expect(second).toMatchObject({ linked: 1, skipped: 0, fileMissing: 1, fetched: 0 })

        // 第三轮：媒体文件补回后恢复干净跳过，并清掉已过期的缺失标记。
        const mediaRoot = join(dataDir as string, 'album', 'media')
        mkdirSync(join(mediaRoot, 'media'), { recursive: true })
        writeFileSync(join(mediaRoot, '123456_p0.jpg'), 'x')
        const third = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [2],
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })
        expect(third).toMatchObject({ linked: 1, skipped: 1, fileMissing: 0, fetched: 0 })
    })

    it('记录在且文件在时，同一作品的其他分P 也一并干净跳过', async () => {
        const db = createFixture()
        // 缓存声明 3 页，相册里只登记了 1 页；缺页由「补全缺页原图」入口处理，
        // 同步本身仍按「记录在且文件在」跳过，不再为缺页反复拉长队列。
        insertCompleteWork(db, '123456', 3)
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 0)
        const mediaRoot = join(dataDir as string, 'album', 'media')
        mkdirSync(join(mediaRoot, 'media'), { recursive: true })
        writeFileSync(join(mediaRoot, '123456_p2.jpg'), 'x')
        const requested: string[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            seqs: [3],
            clientFactory: () => ({
                illustDetail: async (id) => {
                    requested.push(id)
                    return makeDetail(id)
                },
            }),
        })

        // 详情走本地缓存、不请求上游，并且算作干净跳过。
        expect(requested).toEqual([])
        expect(result).toMatchObject({ linked: 1, skipped: 1, fromCache: 1, fetched: 0 })
    })

    it('标签合并写入：保留用户手打标签，多分P 各写一次', async () => {
        const db = createFixture()
        applyAssetTags(db, albumId, 2, ['自定义'])

        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })

        expect(readAssetTagNames(db, 2).sort()).toEqual(['自定义', '風景', '风景'].sort())
        // 同一作品的多分P 也要各自拿到上游标签。
        expect(readAssetTagNames(db, 3).sort()).toEqual(['風景', '风景'].sort())
    })

    it('上游标签超过上限时只截断新增，已有标签保留', async () => {
        const db = createFixture()
        applyAssetTags(db, albumId, 2, ['自定义'])
        const many = Array.from({ length: 25 }, (_value, index) => `tag${String(index)}`)

        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id) => makeDetail(id, { tags: many, translatedTags: [] }),
            }),
        })

        const names = readAssetTagNames(db, 2)
        expect(names).toHaveLength(21)
        expect(names).toContain('自定义')
        expect(names).toContain('tag19')
        expect(names).not.toContain('tag20')
    })

    it('暂停时每条之前都会等待，恢复后继续推进', async () => {
        const db = createFixture()
        let pauses = 0
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            waitIfPaused: async () => {
                pauses += 1
            },
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })

        // 批次开头一次 + 每个资产一次；暂停检查必须在进度回调之前。
        expect(pauses).toBeGreaterThanOrEqual(2)
        expect(result.linked).toBe(2)
    })

    it('连续失败不会提前收尾：退避后继续把整轮跑完', async () => {
        const db = createFixture()
        clearFixtureAssets(db)
        insertSyntheticAssets(db, 12)

        const waits: number[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            sleep: async (ms) => {
                waits.push(ms)
                return true
            },
            clientFactory: () => ({
                illustDetail: async () => {
                    throw new AppError('UNAVAILABLE', '上游持续失败')
                },
            }),
        })

        // 不再带断点收尾：所有条目都被尝试过，失败计数如实上报。
        expect(result.truncated).toBeUndefined()
        expect(result.fetched).toBe(0)
        expect(result.failed).toBe(12)
        // 退避时长单调不减且有上限，不会越退越久到卡死。
        expect(waits.length).toBeGreaterThan(0)
        expect(Math.max(...waits)).toBeLessThanOrEqual(5_000)
        // 整轮扫完清掉断点，下一轮从头重试失败条目。
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM pixiv_sync_checkpoints WHERE album_id = ?')
                .get(albumId),
        ).toEqual({ n: 0 })
    })

    it('失败之间出现一次成功处理会清零连续失败计数', async () => {
        const db = createFixture()
        clearFixtureAssets(db)
        insertSyntheticAssets(db, 15)
        let calls = 0

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            sleep: async () => true,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    calls += 1
                    // 先失败 5 次、成功 1 次、再失败 7 次：成功那次应把连续失败清零。
                    if (calls <= 5 || (calls >= 7 && calls <= 13)) {
                        throw new AppError('UNAVAILABLE', '上游持续失败')
                    }
                    return makeDetail(id)
                },
            }),
        })

        expect(result.truncated).toBeUndefined()
        expect(result.failed).toBe(12)
        expect(result.fetched).toBe(3)
    })

    it('认证失效直接失败，不计入连续失败熔断', async () => {
        const db = createFixture()
        clearFixtureAssets(db)
        insertSyntheticAssets(db, 3)
        let calls = 0

        await expect(
            syncAlbumPixiv({
                database: db,
                dataDir: dataDir as string,
                albumId,
                downloadMissingPages: false,
                clientFactory: () => ({
                    illustDetail: async () => {
                        calls += 1
                        throw new AppError('UNAUTHORIZED', 'Pixiv 登录已失效')
                    },
                }),
            }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        // 第一条就抛出，不按普通失败继续往后跑。
        expect(calls).toBe(1)
    })

    it('限流重试成功后不记为普通失败，也不触发截断', async () => {
        const db = createFixture()
        clearFixtureAssets(db)
        insertSyntheticAssets(db, 1)
        let calls = 0

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            // 限流等待由同步任务自己完成；测试注入立即返回的实现，避免真实等待。
            sleep: async () => true,
            clientFactory: () => ({
                illustDetail: async (id) => {
                    calls += 1
                    if (calls === 1) {
                        throw new AppError('RATE_LIMITED', '上游限流')
                    }
                    return makeDetail(id)
                },
            }),
        })

        expect(calls).toBe(2)
        expect(result.failed).toBe(0)
        expect(result.truncated).toBeUndefined()
        expect(result.fetched).toBe(1)
    })

    it('连续多次限流后自动等待并继续，不截断任务', async () => {
        const db = createFixture()
        clearFixtureAssets(db)
        insertSyntheticAssets(db, 1)
        let calls = 0
        const waits: number[] = []
        const currents: string[] = []

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            onProgress: (value) => {
                if (typeof value.current === 'string') {
                    currents.push(value.current)
                }
            },
            sleep: async (ms) => {
                waits.push(ms)
                return true
            },
            clientFactory: () => ({
                illustDetail: async (id) => {
                    calls += 1
                    if (calls <= 3) {
                        throw new AppError('RATE_LIMITED', '上游限流')
                    }
                    return makeDetail(id)
                },
            }),
        })

        // 三次限流都重试同一条详情，第四次成功后继续任务，而不是中途收尾。
        expect(calls).toBe(4)
        expect(waits).toEqual([1_000, 1_000, 1_000])
        expect(currents.filter((value) => value.startsWith('限流等待'))).toHaveLength(3)
        expect(result.failed).toBe(0)
        expect(result.fetched).toBe(1)
        expect(result.linked).toBe(1)
        expect(result.truncated).toBeUndefined()
        expect(result.truncatedReason).toBeUndefined()
    })

    it('限流等待期间取消时安静停止，不记为失败', async () => {
        const db = createFixture()
        clearFixtureAssets(db)
        insertSyntheticAssets(db, 2)
        const controller = new AbortController()
        let calls = 0

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            signal: controller.signal,
            // 用真实可中止等待并主动取消：验证取消能打断限流等待，而不是等满冷却。
            sleep: (ms, signal) => {
                globalThis.setTimeout(() => controller.abort(), 10)
                return sleepAbortable(ms * 5, signal)
            },
            clientFactory: () => ({
                illustDetail: async () => {
                    calls += 1
                    throw new AppError('RATE_LIMITED', '上游限流')
                },
            }),
        })

        // 第一次请求被限流后进入等待，取消后不再发第二次请求。
        expect(calls).toBe(1)
        expect(result.failed).toBe(0)
        expect(result.truncated).toBeUndefined()
        expect(result.truncatedReason).toBeUndefined()
        // 当前资产没有完成，不写断点，下一轮仍会从它开始。
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM pixiv_sync_checkpoints WHERE album_id = ?')
                .get(albumId),
        ).toEqual({ n: 0 })
    })

    it('未登录时抛出 UNAVAILABLE', async () => {
        const db = createFixture()
        clearPixivCredentials(dataDir as string)

        await expect(
            syncAlbumPixiv({
                database: db,
                dataDir: dataDir as string,
                albumId,
            }),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })
})

describe('Pixiv 同步待同步集合', () => {
    it('可恢复网络失败不清空已有缓存，也不当成登录失效', async () => {
        const db = createFixture()
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })
        db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            albumId,
            4,
            '00000004',
            '00000001',
            '00000001-0123456789ab-00000004',
            'media/654321_p0.jpg',
            '654321_p0.jpg',
            'jpg',
            'image/jpeg',
            'image',
            4000,
        )
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async () => {
                    throw new AppError('UNAVAILABLE', 'Pixiv 请求失败：HTTP 503')
                },
            }),
        })
        expect(result).toMatchObject({ failed: 1, linked: 0 })
        expect(readWork(db, '123456')).toMatchObject({ title: '海边', status: 'ok' })
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS total FROM pixiv_links WHERE album_id = ? AND illust_id = ?',
                )
                .get(albumId, '123456'),
        ).toEqual({ total: 2 })
    })

    it('无标签作品完成同步后下一轮不再计入待同步，也不再请求上游', async () => {
        const db = createFixture()
        const requested: string[] = []
        const clientFactory = () => ({
            illustDetail: async (id: string) => {
                requested.push(id)
                return makeDetail(id, { tags: [], translatedTags: [] })
            },
        })

        const first = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory,
        })
        expect(first).toMatchObject({ linked: 2, failed: 0, fetched: 1 })

        const progress: { done: number; total: number }[] = []
        const second = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            onProgress: (value) => progress.push({ done: value.done, total: value.total }),
            clientFactory,
        })

        // 标签合法为空数组也算完整缓存：第二轮应完全没有待同步资产。
        expect(progress[0]).toEqual({ done: 0, total: 0 })
        expect(second).toEqual({
            linked: 0,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 0,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })
        expect(requested).toEqual(['123456'])
    })

    it('完整同步后成功项退出待同步，失败项下一轮只按失败与新增统计', async () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            albumId,
            4,
            '00000004',
            '00000001',
            '00000001-0123456789ab-00000004',
            'media/654321_p0.jpg',
            '654321_p0.jpg',
            'jpg',
            'image/jpeg',
            'image',
            4000,
        )
        const requested: string[] = []
        const clientFactory = (fail: boolean) => ({
            /* 构造测试客户端工厂 */
            illustDetail: async (id: string) => {
                requested.push(id)
                if (fail && id === '654321') {
                    throw new AppError('UNAVAILABLE', '上游暂时不可用')
                }
                return makeDetail(id)
            },
        })

        const first = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => clientFactory(true),
        })
        expect(first).toMatchObject({ linked: 2, failed: 1, missing: 0 })
        expect(requested).toEqual(['654321', '123456'])

        const secondProgress: { done: number; total: number }[] = []
        const second = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            onProgress: (value) => secondProgress.push({ done: value.done, total: value.total }),
            clientFactory: () => clientFactory(false),
        })

        // 第二轮只重试失败的 654321；成功过的 123456 不再出现，也不计入分母。
        expect(requested).toEqual(['654321', '123456', '654321'])
        expect(secondProgress[0]).toEqual({ done: 0, total: 1 })
        expect(secondProgress.at(-1)).toEqual({ done: 1, total: 1 })
        expect(second).toMatchObject({ linked: 1, failed: 0, fetched: 1 })

        const thirdProgress: { done: number; total: number }[] = []
        await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            onProgress: (value) => thirdProgress.push({ done: value.done, total: value.total }),
            clientFactory: () => clientFactory(false),
        })
        expect(thirdProgress[0]).toEqual({ done: 0, total: 0 })
    })

    it('404 标记后即使执行数据清理，下一轮也不再进入待同步', async () => {
        const db = createFixture()
        const requested: string[] = []
        const clientFactory = () => ({
            illustDetail: async (id: string): Promise<PixivIllustDetail> => {
                requested.push(id)
                throw new AppError('NOT_FOUND', 'Pixiv 作品不存在或已删除')
            },
        })

        const first = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            prefetchDetails: true,
            downloadMissingPages: false,
            clientFactory,
        })
        expect(first).toMatchObject({ linked: 0, missing: 2, failed: 0 })
        expect(requested).toEqual(['123456'])

        // 用户打开 Pixiv 作品页会静默执行即时清理：不能把占位行与占位链接一起删掉，
        // 否则下一轮同步会把已经确认删除的作品全部重新排队请求 404。
        repairPixivData({ database: db })

        const progress: { done: number; total: number }[] = []
        const second = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            prefetchDetails: true,
            downloadMissingPages: false,
            onProgress: (value) => progress.push({ done: value.done, total: value.total }),
            clientFactory,
        })
        expect(second).toEqual({
            linked: 0,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 0,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })
        expect(progress[0]).toEqual({ done: 0, total: 0 })
        expect(requested).toEqual(['123456'])
    })
})

describe('Pixiv 同步进度实时性', () => {
    it('限流等待按秒持续上报进度，进度单调且完成到 100%', async () => {
        const db = createFixture()
        // 只保留一个待同步分P，便于精确断言分母。
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq = ?').run(albumId, 3)
        let fetchCalls = 0
        const client = new PixivClient({
            accessToken: 'token',
            userId: '42',
            minIntervalMs: 0,
            maxRetries: 0,
            sleep: async () => undefined,
            fetchImpl: (async () => {
                fetchCalls += 1
                if (fetchCalls === 1) {
                    return new Response('', { status: 429, headers: { 'retry-after': '3' } })
                }
                return new Response(
                    JSON.stringify({
                        illust: {
                            id: '123456',
                            title: '测试',
                            type: 'illust',
                            user: { id: '77', name: '画师' },
                            page_count: 1,
                            meta_pages: [],
                            meta_single_page: { original_image_url: 'https://img/123456_p0.jpg' },
                            tags: [{ name: '風景' }],
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                )
            }) as typeof fetch,
        })
        const progress: { done: number; total: number; current?: string | null }[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            sleep: async () => true,
            onProgress: (value) =>
                progress.push({
                    done: value.done,
                    total: value.total,
                    current: value.current,
                }),
            clientFactory: () => client,
        })
        expect(result).toMatchObject({ linked: 1, fetched: 1, failed: 0 })

        const waits = progress.filter(
            (item) => typeof item.current === 'string' && item.current.startsWith('限流等待'),
        )
        expect(waits.map((item) => item.current)).toEqual([
            '限流等待 3s',
            '限流等待 2s',
            '限流等待 1s',
        ])
        expect(waits.every((item) => item.done === 0 && item.total === 1)).toBe(true)
        let previousDone = 0
        let previousTotal = 0
        for (const item of progress) {
            expect(item.done).toBeGreaterThanOrEqual(previousDone)
            expect(item.total).toBeGreaterThanOrEqual(previousTotal)
            expect(item.done).toBeLessThanOrEqual(item.total)
            previousDone = item.done
            previousTotal = item.total
        }
        expect(progress.at(-1)).toMatchObject({ done: 1, total: 1 })
    })
})

describe('Pixiv 同步修复回归', () => {
    it('本地缓存命中且尚未关联时也合并作品标签', async () => {
        const db = createFixture()
        insertCompleteWork(db, '123456')
        // 只保留 p0 资产，且不预置关联；本地文件已在盘上会走缓存命中快捷路径。
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq IN (1, 3)').run(albumId)
        const mediaRoot = join(dataDir as string, 'album', 'media')
        mkdirSync(mediaRoot, { recursive: true })
        writeFileSync(join(mediaRoot, '123456_p0.jpg'), 'x')

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async () => {
                    throw new Error('缓存命中不应请求上游')
                },
            }),
        })

        expect(result).toMatchObject({ linked: 1, skipped: 1, fromCache: 1, fetched: 0 })
        expect(readAssetTagNames(db, 2).sort()).toEqual(['風景', '风景'].sort())
    })

    it('多页作品缺一页时，在盘分P 不会提前清掉缺失标记', async () => {
        const db = createFixture()
        insertCompleteWork(db, '123456', 2)
        db.prepare(
            'UPDATE assets SET filename = ?, storage_key = ? WHERE album_id = ? AND seq = 3',
        ).run('123456_p1.jpg', 'media/123456_p1.jpg', albumId)
        // 让在盘的 p0 先被处理，且作品上一轮已带着缺失标记：旧逻辑会在这里清掉标记。
        db.prepare('UPDATE assets SET added_at = 4000 WHERE album_id = ? AND seq = 2').run(albumId)
        db.prepare(
            'INSERT INTO pixiv_marks (album_id, illust_id, status, checked_at) VALUES (?, ?, ?, 1)',
        ).run(albumId, '123456', 'file-missing')
        const mediaRoot = join(dataDir as string, 'album', 'media')
        mkdirSync(mediaRoot, { recursive: true })
        writeFileSync(join(mediaRoot, '123456_p0.jpg'), 'x')

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })

        expect(result).toMatchObject({ linked: 2, skipped: 1, fileMissing: 1 })
        expect(
            db
                .prepare('SELECT status FROM pixiv_marks WHERE album_id = ? AND illust_id = ?')
                .get(albumId, '123456'),
        ).toEqual({ status: 'file-missing' })
    })

    it('0 字节残留文件按缺失处理', async () => {
        const db = createFixture()
        insertCompleteWork(db, '123456')
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq IN (1, 3)').run(albumId)
        const mediaRoot = join(dataDir as string, 'album', 'media')
        mkdirSync(mediaRoot, { recursive: true })
        writeFileSync(join(mediaRoot, '123456_p0.jpg'), '')

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({ illustDetail: async (id) => makeDetail(id) }),
        })

        expect(result).toMatchObject({ linked: 1, skipped: 0, fileMissing: 1 })
    })

    it('宽松文件名筛中但无法解析的资产写入忽略记录，下一轮不再重复挑选', async () => {
        const db = createFixture()
        db.prepare('DELETE FROM assets WHERE album_id = ? AND seq IN (2, 3)').run(albumId)
        db.prepare('UPDATE assets SET filename = ? WHERE album_id = ? AND seq = 1').run(
            'abc1234_p0.jpg',
            albumId,
        )
        let detailCalls = 0
        const base = {
            database: db,
            dataDir: dataDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({
                illustDetail: async (id: string) => {
                    detailCalls += 1
                    return makeDetail(id)
                },
            }),
        }

        const first = await syncAlbumPixiv(base)
        expect(first).toMatchObject({ linked: 0, missing: 1, fetched: 0 })
        expect(detailCalls).toBe(0)
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS total FROM pixiv_ignored_assets WHERE album_id = ? AND asset_seq = 1',
                )
                .get(albumId),
        ).toEqual({ total: 1 })

        const second = await syncAlbumPixiv(base)
        expect(second).toMatchObject({
            linked: 0,
            missing: 0,
            skipped: 0,
            fromCache: 0,
            fetched: 0,
            fileMissing: 0,
        })
        expect(detailCalls).toBe(0)
    })
})
