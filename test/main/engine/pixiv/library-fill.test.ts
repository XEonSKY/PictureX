/**
 * Pixiv 资料库补齐：只挑没有本地副本的作品，按批下载，连续失败即收尾。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import type { PixivDownloadOptions } from '../../../../src/main/domain/pixiv/download.ts'
import type { PixivDownloadResult } from '../../../../src/renderer/contracts'
import {
    countMissingLibraryWorks,
    fillMissingLibraryWorks,
} from '../../../../src/main/domain/pixiv/library-fill.ts'
import { PIXIV_LOCAL_FILE_MISSING } from '../../../../src/main/domain/pixiv/local-cache.ts'

/** 测试用相册 ID。 */
const albumId = 'a1b2c3d4e5f6'

/** 测试用设备 ID。 */
const deviceId = '7a3f91c2'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 打开临时数据库并写入一条相册记录。
 *
 * @returns 测试数据库
 */
function setup(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-fill-library-'))
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '补齐相册', 2, 0, '{}', 'online', 1, 1)`,
    ).run(albumId, join(workDir, 'album'))
    return db
}

/**
 * 写入一件作品缓存。
 *
 * @param db 数据库
 * @param id 作品 ID
 * @param options 状态与本地标记
 * @returns 无
 */
function insertWork(
    db: AppDatabase,
    id: string,
    options: { status?: string; local?: boolean; updatedAt?: number } = {},
): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at, status, has_local_ever)
         VALUES (?, '', '', 1, ?, ?, ?)`,
    ).run(id, options.updatedAt ?? 1000, options.status ?? 'ok', options.local === true ? 1 : 0)
}

/**
 * 为作品写入一条已落盘的资产与链接。
 *
 * @param db 数据库
 * @param id 作品 ID
 * @param seq 资产序号
 * @returns 无
 */
function insertLocalAsset(db: AppDatabase, id: string, seq: number): void {
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1000, 8, 6, 'hash', 1000, 1000)`,
    ).run(
        albumId,
        seq,
        seq.toString(16).padStart(8, '0'),
        deviceId,
        `${deviceId}-${albumId}-${seq.toString(16).padStart(8, '0')}`,
        `0000/${String(seq).padStart(8, '0')}.jpg`,
        `${id}_p0.jpg`,
    )
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, 0)',
    ).run(albumId, seq, id)
}

/**
 * 构造一次下载结果。
 *
 * @param ids 本批作品 ID
 * @param succeeded 是否按成功返回
 * @returns 下载统计
 */
function downloadResult(ids: readonly string[], succeeded: boolean): PixivDownloadResult {
    return {
        works: succeeded ? ids.length : 0,
        pages: succeeded ? ids.length * 2 : 0,
        failed: succeeded ? 0 : ids.length,
        failedIllustIds: succeeded ? [] : [...ids],
        bookmarked: 0,
        albumId,
        dir: null,
        partial: false,
        partialIllustIds: [],
        missingPages: 0,
    }
}

describe('资料库补齐', () => {
    it('只统计没有本地副本且未标记缺失的作品', () => {
        const db = setup()
        insertWork(db, '100', { updatedAt: 5 })
        insertWork(db, '101', { updatedAt: 4 })
        insertWork(db, '102', { status: 'missing', updatedAt: 3 })
        insertWork(db, '103', { local: true, updatedAt: 2 })
        // 已经有本地资产的作品即使标记没刷新，也不该进队列。
        insertWork(db, '104', { updatedAt: 1 })
        insertLocalAsset(db, '104', 1)

        expect(countMissingLibraryWorks(db, albumId)).toBe(2)
    })

    it('按批下载并把作品标记为本地', async () => {
        const db = setup()
        for (const id of ['200', '201', '202', '203', '204', '205']) {
            insertWork(db, id)
        }
        const batches: string[][] = []
        const progress: number[] = []
        const result = await fillMissingLibraryWorks({
            database: db,
            dataDir: join(workDir ?? '', 'data'),
            albumId,
            client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
            ugoiraToGif: true,
            bookmarkAfter: false,
            onProgress: (done) => {
                progress.push(done)
            },
            download: async (options: PixivDownloadOptions) => {
                batches.push([...options.illustIds])
                for (const id of options.illustIds) {
                    db.prepare('UPDATE pixiv_illusts SET has_local_ever = 1 WHERE id = ?').run(id)
                }
                return downloadResult(options.illustIds, true)
            },
        })

        expect(batches).toEqual([
            ['205', '204', '203', '202'],
            ['201', '200'],
        ])
        expect(result.works).toBe(6)
        expect(result.pages).toBe(12)
        expect(result.failed).toBe(0)
        expect(result.remaining).toBe(0)
        expect(progress.at(0)).toBe(0)
        expect(progress.at(-1)).toBe(6)
    })

    it('连续失败达到阈值后收尾，剩余作品留给下一轮', async () => {
        const db = setup()
        for (let index = 0; index < 12; index += 1) {
            insertWork(db, String(300 + index))
        }
        let attempts = 0
        const result = await fillMissingLibraryWorks({
            database: db,
            dataDir: join(workDir ?? '', 'data'),
            albumId,
            client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
            ugoiraToGif: true,
            bookmarkAfter: false,
            download: async (options: PixivDownloadOptions) => {
                attempts += options.illustIds.length
                return downloadResult(options.illustIds, false)
            },
        })

        expect(attempts).toBe(8)
        expect(result.works).toBe(0)
        expect(result.failed).toBe(8)
        expect(result.remaining).toBe(12)
    })

    it('没有待补齐作品时不发起下载', async () => {
        const db = setup()
        insertWork(db, '400', { local: true })
        let called = false
        const result = await fillMissingLibraryWorks({
            database: db,
            dataDir: join(workDir ?? '', 'data'),
            albumId,
            client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
            ugoiraToGif: true,
            bookmarkAfter: false,
            download: async () => {
                called = true
                return downloadResult([], true)
            },
        })

        expect(called).toBe(false)
        expect(result.remaining).toBe(0)
    })

    it('部分完成不计成功并进入冷却重试，冷却结束后再补齐', async () => {
        const db = setup()
        insertWork(db, '600', { updatedAt: 10 })
        let calls = 0
        let mode: 'partial' | 'ok' = 'partial'
        const now = 10_000_000_000
        const download = async (options: PixivDownloadOptions): Promise<PixivDownloadResult> => {
            calls += 1
            if (mode === 'partial') {
                return {
                    works: 0,
                    pages: 1,
                    failed: 0,
                    failedIllustIds: [],
                    bookmarked: 0,
                    albumId,
                    dir: null,
                    partial: true,
                    partialIllustIds: [...options.illustIds],
                    missingPages: 1,
                }
            }
            for (const id of options.illustIds) {
                db.prepare('UPDATE pixiv_illusts SET has_local_ever = 1 WHERE id = ?').run(id)
            }
            return downloadResult(options.illustIds, true)
        }
        const base = {
            database: db,
            dataDir: join(workDir ?? '', 'data'),
            albumId,
            client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
            ugoiraToGif: true,
            bookmarkAfter: false,
            download,
        }

        const first = await fillMissingLibraryWorks({ ...base, now: () => now })
        expect(first).toMatchObject({ works: 0, failed: 1, remaining: 1 })
        expect(calls).toBe(1)

        // 冷却期内跳过失败作品，不反复请求同一批。
        const second = await fillMissingLibraryWorks({ ...base, now: () => now })
        expect(second).toMatchObject({ works: 0, failed: 0, remaining: 1 })
        expect(calls).toBe(1)

        mode = 'ok'
        const third = await fillMissingLibraryWorks({
            ...base,
            now: () => now + 6 * 60 * 1000,
        })
        expect(third).toMatchObject({ works: 1, failed: 0, remaining: 0 })
        expect(calls).toBe(2)
        expect(
            db
                .prepare('SELECT COUNT(*) AS total FROM pixiv_fill_retries WHERE album_id = ?')
                .get(albumId),
        ).toEqual({ total: 0 })
    })

    it('冷却期内跳过队首失败作品，后续作品不会被永久阻塞', async () => {
        const db = setup()
        for (let index = 0; index < 12; index += 1) {
            insertWork(db, String(800 + index), { updatedAt: 100 + index })
        }
        const now = 10_000_000_000
        let allowSuccess = false
        const attempted: string[][] = []
        const base = {
            database: db,
            dataDir: join(workDir ?? '', 'data'),
            albumId,
            client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
            ugoiraToGif: true,
            bookmarkAfter: false,
            now: () => now,
            download: async (options: PixivDownloadOptions): Promise<PixivDownloadResult> => {
                attempted.push([...options.illustIds])
                if (!allowSuccess) {
                    return downloadResult(options.illustIds, false)
                }
                for (const id of options.illustIds) {
                    db.prepare('UPDATE pixiv_illusts SET has_local_ever = 1 WHERE id = ?').run(id)
                }
                return downloadResult(options.illustIds, true)
            },
        }

        const first = await fillMissingLibraryWorks(base)
        expect(first).toMatchObject({ works: 0, failed: 8, remaining: 12 })
        expect(attempted).toEqual([
            ['811', '810', '809', '808'],
            ['807', '806', '805', '804'],
        ])

        // 同一时间再次运行：失败作品处于冷却期，队尾作品得以下载，而不是重复卡在队首。
        allowSuccess = true
        const second = await fillMissingLibraryWorks(base)
        expect(second).toMatchObject({ works: 4, failed: 0, remaining: 8 })
        expect(attempted.at(-1)).toEqual(['803', '802', '801', '800'])
    })

    it('本地只有部分页时不置本地标记，也不提前清缺失标记', async () => {
        const db = setup()
        const root = join(workDir as string, 'album')
        mkdirSync(join(root, '0000'), { recursive: true })
        writeFileSync(join(root, '0000', '00000001.jpg'), 'local-p0')
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, tags_json, translated_tags_json,
                page_urls_json, is_ugoira, fetched_at, status, updated_at, has_local_ever
             ) VALUES ('550', '两页作品', '画师', '77', 2, '[]', '[]', ?, 0, 1000, 'ok', 1000, 0)`,
        ).run(JSON.stringify(['https://img/550_p0.jpg', 'https://img/550_p1.jpg']))
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at)
             VALUES (?, 1, '00000001', ?, ?, '0000/00000001.jpg', '550_p0.jpg', 'jpg',
                'image/jpeg', 'image', 1000)`,
        ).run(albumId, deviceId, `${deviceId}-${albumId}-00000001`)
        db.prepare(
            'INSERT INTO pixiv_marks (album_id, illust_id, status, checked_at) VALUES (?, ?, ?, 1)',
        ).run(albumId, '550', PIXIV_LOCAL_FILE_MISSING)

        const result = await fillMissingLibraryWorks({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
            ugoiraToGif: true,
            bookmarkAfter: false,
            download: async (options) => downloadResult(options.illustIds, false),
        })

        expect(result).toMatchObject({ works: 0, failed: 1, remaining: 1 })
        expect(
            db.prepare("SELECT has_local_ever FROM pixiv_illusts WHERE id = '550'").get(),
        ).toEqual({ has_local_ever: 0 })
        expect(
            db
                .prepare('SELECT status FROM pixiv_marks WHERE album_id = ? AND illust_id = ?')
                .get(albumId, '550'),
        ).toEqual({ status: PIXIV_LOCAL_FILE_MISSING })
        // 部分页已建立关联，剩余页仍留在重试队列。
        expect(
            db
                .prepare(
                    'SELECT COUNT(*) AS total FROM pixiv_fill_retries WHERE album_id = ? AND illust_id = ?',
                )
                .get(albumId, '550'),
        ).toEqual({ total: 1 })
    })
})

describe('资料库本地已有图片直接关联', () => {
    it('相册已有完整本地文件时直接关联，不下载也不请求同步', async () => {
        const db = setup()
        const albumRoot = join(workDir as string, 'album')
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, tags_json, translated_tags_json,
                page_urls_json, is_ugoira, fetched_at, status, updated_at, has_local_ever
             ) VALUES (?, '缓存标题', '画师', '77', 2, '["風景"]', '["风景"]', ?, 0, 1000, 'ok', 1000, 0)`,
        ).run('500', JSON.stringify(['https://img/500_p0.jpg', 'https://img/500_p1.jpg']))
        const insertAsset = db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', ?)`,
        )
        for (let index = 0; index < 2; index += 1) {
            const seq = index + 1
            const storageKey = `0000/${String(seq).padStart(8, '0')}.jpg`
            insertAsset.run(
                albumId,
                seq,
                seq.toString(16).padStart(8, '0'),
                deviceId,
                `${deviceId}-${albumId}-${String(seq).padStart(8, '0')}`,
                storageKey,
                `500_p${String(index)}.jpg`,
                1000 + index,
            )
            const target = join(albumRoot, storageKey)
            mkdirSync(join(albumRoot, '0000'), { recursive: true })
            writeFileSync(target, `local-${String(index)}`)
        }
        let downloadCalls = 0
        let clientCalls = 0

        const result = await fillMissingLibraryWorks({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            client: {
                illustDetail: async () => {
                    clientCalls += 1
                    throw new Error('本地已有资料不应请求上游')
                },
            },
            ugoiraToGif: true,
            bookmarkAfter: false,
            download: async () => {
                downloadCalls += 1
                throw new Error('本地已有完整文件不应走下载')
            },
        })

        expect(downloadCalls).toBe(0)
        expect(clientCalls).toBe(0)
        expect(result).toEqual({ works: 1, pages: 2, failed: 0, remaining: 0 })
        const links = db
            .prepare(
                'SELECT asset_seq, illust_id, page_index FROM pixiv_links WHERE album_id = ? ORDER BY page_index',
            )
            .all(albumId)
        expect(links).toEqual([
            { asset_seq: 1, illust_id: '500', page_index: 0 },
            { asset_seq: 2, illust_id: '500', page_index: 1 },
        ])
        const tagRows = db
            .prepare(
                `SELECT g.name FROM asset_tags AS link
                 JOIN global_tags AS g ON g.id = link.tag_id
                 WHERE link.album_id = ? AND link.asset_seq = 1 ORDER BY g.name`,
            )
            .all(albumId) as unknown as { name: string }[]
        expect(tagRows.map((row) => row.name)).toEqual(['風景', '风景'])
        // 本地文件与作品缓存都不被覆盖。
        expect(readFileSync(join(albumRoot, '0000', '00000001.jpg'), 'utf8')).toBe('local-0')
        const work = db
            .prepare('SELECT title, has_local_ever FROM pixiv_illusts WHERE id = ?')
            .get('500') as { title: string; has_local_ever: number }
        expect(work).toEqual({ title: '缓存标题', has_local_ever: 1 })
    })
})
