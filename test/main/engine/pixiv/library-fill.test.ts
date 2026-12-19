/**
 * Pixiv 资料库补齐：只挑没有本地副本的作品，按批下载，连续失败即收尾。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import type { PixivDownloadOptions } from '../../../../src/main/engine/pixiv/download.ts'
import type { PixivDownloadResult } from '../../../../src/renderer/contracts'
import {
    countMissingLibraryWorks,
    fillMissingLibraryWorks,
} from '../../../../src/main/engine/pixiv/library-fill.ts'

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
})
