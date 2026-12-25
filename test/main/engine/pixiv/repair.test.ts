/**
 * Pixiv 数据清理：只删除缺少作者 ID 的作品，并连带清掉它们的相册分页关联。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { repairPixivData } from '../../../../src/main/domain/pixiv/repair.ts'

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
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-repair-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    return db
}

/**
 * 写入一条作品缓存。
 *
 * @param db 应用数据库
 * @param id 插画 ID
 * @param userId 作者 ID；null 或空串表示缺失作者 ID
 * @returns 无
 */
function insertWork(db: AppDatabase, id: string, userId: string | null): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, updated_at)
         VALUES (?, ?, '画师', ?, 1, 1000)`,
    ).run(id, `作品 ${id}`, userId)
}

/**
 * 写入一条相册分页关联。
 *
 * @param db 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param illustId 插画 ID
 * @returns 无
 */
function insertLink(db: AppDatabase, albumId: string, seq: number, illustId: string): void {
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, 0)',
    ).run(albumId, seq, illustId)
}

/**
 * 统计行数。
 *
 * @param db 应用数据库
 * @param sql 计数语句
 * @param params 绑定参数
 * @returns 行数
 */
function count(db: AppDatabase, sql: string, ...params: (string | number)[]): number {
    const row = db.prepare(sql).get(...params) as unknown as { total: number }
    return row.total
}

describe('Pixiv 数据清理', () => {
    it('只删除缺少作者 ID 的作品，并连带删除它们的关联', () => {
        const db = createFixture()
        insertWork(db, '101', '77')
        insertWork(db, '102', null)
        insertWork(db, '103', '')
        insertLink(db, 'album1', 1, '101')
        insertLink(db, 'album1', 2, '102')
        insertLink(db, 'album1', 3, '103')
        db.prepare("INSERT INTO pixiv_authors (user_id, user_name) VALUES ('77', '画师')").run()
        db.prepare("INSERT INTO pixiv_tags (tag, translated_name) VALUES ('風景', '风景')").run()

        const result = repairPixivData({ database: db })

        expect(result).toEqual({ works: 2, links: 2, taskId: null })
        const remaining = db
            .prepare('SELECT id FROM pixiv_illusts ORDER BY id')
            .all() as unknown as {
            id: string
        }[]
        expect(remaining.map((row) => row.id)).toEqual(['101'])
        expect(
            count(db, 'SELECT COUNT(*) AS total FROM pixiv_links WHERE album_id = ?', 'album1'),
        ).toBe(1)
        // 作者与标签表的主键不是 user_id，不参与本次清理。
        expect(count(db, 'SELECT COUNT(*) AS total FROM pixiv_authors')).toBe(1)
        expect(count(db, 'SELECT COUNT(*) AS total FROM pixiv_tags')).toBe(1)
    })

    it('没有可清理作品时返回零计数', () => {
        const db = createFixture()
        insertWork(db, '201', '88')
        insertLink(db, 'album1', 1, '201')

        expect(repairPixivData({ database: db })).toEqual({ works: 0, links: 0, taskId: null })
        expect(count(db, 'SELECT COUNT(*) AS total FROM pixiv_links')).toBe(1)
    })

    it('保留上游已删除作品的占位行与占位关联', () => {
        const db = createFixture()
        insertWork(db, '301', null)
        db.prepare("UPDATE pixiv_illusts SET status = 'missing' WHERE id = '301'").run()
        insertWork(db, '302', null)
        insertLink(db, 'album1', 1, '301')
        insertLink(db, 'album1', 2, '302')

        const result = repairPixivData({ database: db })

        // 占位行没有作者 ID 属于预期：保留它和占位关联，避免作品每轮同步都被重新拉回队列。
        expect(result).toEqual({ works: 1, links: 1, taskId: null })
        expect(count(db, 'SELECT COUNT(*) AS total FROM pixiv_illusts WHERE id = ?', '301')).toBe(1)
        expect(
            count(db, 'SELECT COUNT(*) AS total FROM pixiv_links WHERE illust_id = ?', '301'),
        ).toBe(1)
        expect(count(db, 'SELECT COUNT(*) AS total FROM pixiv_illusts WHERE id = ?', '302')).toBe(0)
        expect(
            count(db, 'SELECT COUNT(*) AS total FROM pixiv_links WHERE illust_id = ?', '302'),
        ).toBe(0)
    })

    it('不删除相册资产本体', () => {
        const db = createFixture()
        db.prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision,
                capabilities_json, status, last_opened_at, last_synced_at)
             VALUES ('a1', '', '相册', 2, 0, '{}', 'online', 0, 0)`,
        ).run()
        db.prepare(
            `INSERT INTO assets (
                album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at
            ) VALUES ('a1', 1, '00000001', '00000001', 'dev-a1-00000001', 'media/1.jpg',
                '12345678_p0.jpg', 'jpg', 'image/jpeg', 'image', 1000)`,
        ).run()
        insertWork(db, '12345678', null)
        insertLink(db, 'a1', 1, '12345678')

        const result = repairPixivData({ database: db })

        expect(result).toMatchObject({ works: 1, links: 1 })
        expect(count(db, 'SELECT COUNT(*) AS total FROM assets WHERE album_id = ?', 'a1')).toBe(1)
    })

    it('清理完成后写入标记，重复调用不再扫描与删除', () => {
        const db = createFixture()
        insertWork(db, '401', null)
        insertLink(db, 'album1', 1, '401')

        expect(repairPixivData({ database: db })).toEqual({ works: 1, links: 1, taskId: null })
        expect(
            db.prepare("SELECT value FROM kv WHERE key = 'pixiv_repair_empty_user_v1'").get(),
        ).toEqual({ value: '1' })

        // 标记写入后再次调用直接返回零计数，不再进入写事务扫描作品表。
        insertWork(db, '402', null)
        insertLink(db, 'album1', 2, '402')
        expect(repairPixivData({ database: db })).toEqual({ works: 0, links: 0, taskId: null })
        expect(count(db, 'SELECT COUNT(*) AS total FROM pixiv_illusts WHERE id = ?', '402')).toBe(1)
    })
})
