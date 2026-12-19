import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    baselineVersion,
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'

let workDir: string | undefined
let db: AppDatabase | undefined

/**
 * 创建临时数据库。
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-db-'))
    db = openAppDatabase(join(workDir, 'app.db'))
    return db
}

afterEach(() => {
    db?.close()
    db = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('app.db', () => {
    it('按基线建库并记录版本', () => {
        const database = createDatabase()
        const version = database.handle.prepare('PRAGMA user_version').get() as {
            user_version: number
        }
        expect(version.user_version).toBe(baselineVersion)
    })

    it('创建核心表与索引', () => {
        const database = createDatabase()
        const tables = database.handle
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all() as { name: string }[]
        const names = tables.map((row) => row.name)
        for (const table of ['albums', 'assets', 'tags', 'asset_tags', 'tasks']) {
            expect(names).toContain(table)
        }
        const indexes = database.handle
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'assets_%'")
            .all() as { name: string }[]
        expect(indexes.length).toBeGreaterThan(0)
    })

    it('预编译语句带缓存', () => {
        const database = createDatabase()
        expect(database.prepare('SELECT 1')).toBe(database.prepare('SELECT 1'))
    })

    it('事务失败时回滚', () => {
        const database = createDatabase()
        database.handle.exec("INSERT INTO kv (key, value) VALUES ('a', '1')")
        expect(() =>
            database.transaction(() => {
                database.handle.exec("INSERT INTO kv (key, value) VALUES ('b', '2')")
                throw new Error('rollback')
            }),
        ).toThrow('rollback')
        const rows = database.handle.prepare('SELECT key FROM kv').all() as { key: string }[]
        const keys = rows.map((row) => row.key)
        expect(keys).toContain('a')
        expect(keys).not.toContain('b')
    })

    it('拒绝 async 事务回调', () => {
        const database = createDatabase()
        expect(() =>
            database.transaction(async () => {
                database.handle.exec("INSERT INTO kv (key, value) VALUES ('b', '2')")
            }),
        ).toThrow('transaction 不接受 async 回调')
        const rows = database.handle.prepare('SELECT key FROM kv').all() as { key: string }[]
        expect(rows.map((row) => row.key)).not.toContain('b')
    })

    it('10 万行 keyset 首页查询 ≤ 80ms', () => {
        const database = createDatabase()
        const now = Date.now()
        const insert = database.handle.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        database.transaction(() => {
            for (let index = 1; index <= 100_000; index += 1) {
                const hex = index.toString(16).padStart(8, '0')
                insert.run(
                    '0a1b2c3d4e5f',
                    index,
                    hex,
                    '7a3f91c2',
                    `7a3f91c2-0a1b2c3d4e5f-${hex}`,
                    `0000/${hex}.jpg`,
                    `${hex}.jpg`,
                    'jpg',
                    'image/jpeg',
                    'image',
                    1024,
                    1600,
                    1200,
                    now - index,
                    now - index,
                )
            }
        })

        const statement = database.prepare(
            `SELECT global_id, seq FROM assets
             WHERE album_id = ? AND deleted_at IS NULL
             ORDER BY taken_at DESC, seq DESC LIMIT ?`,
        )
        const started = performance.now()
        const rows = statement.all('0a1b2c3d4e5f', 200) as { global_id: string }[]
        const elapsed = performance.now() - started

        expect(rows).toHaveLength(200)
        expect(elapsed).toBeLessThan(80)
    }, 30_000)

    it('10 万行全局库 keyset 首页查询走索引且 ≤ 80ms', () => {
        const database = createDatabase()
        const now = Date.now()
        const insert = database.handle.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        database.transaction(() => {
            for (let index = 1; index <= 100_000; index += 1) {
                const hex = index.toString(16).padStart(8, '0')
                insert.run(
                    '0a1b2c3d4e5f',
                    index,
                    hex,
                    '7a3f91c2',
                    `7a3f91c2-0a1b2c3d4e5f-${hex}`,
                    `0000/${hex}.jpg`,
                    `${hex}.jpg`,
                    'jpg',
                    'image/jpeg',
                    'image',
                    1024,
                    1600,
                    1200,
                    index % 10 === 0 ? null : now - index,
                    now - index,
                    // 每 100 行插入一条墓碑，验证过滤条件不会破坏索引排序。
                    index % 100 === 0 ? now : null,
                )
            }
        })

        const statement = database.prepare(
            `SELECT global_id, seq FROM assets
             WHERE deleted_at IS NULL
             ORDER BY COALESCE(taken_at, added_at) DESC, seq DESC LIMIT ?`,
        )
        const started = performance.now()
        const rows = statement.all(200) as { global_id: string }[]
        const elapsed = performance.now() - started

        expect(rows).toHaveLength(200)
        expect(elapsed).toBeLessThan(80)
    }, 30_000)

    it('全库游标索引覆盖排序值与相册 ID', () => {
        const database = createDatabase()
        const index = database.handle
            .prepare(
                "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'assets_library_cursor_idx'",
            )
            .get() as { name: string; sql: string } | undefined
        expect(index?.name).toBe('assets_library_cursor_idx')
        expect(index?.sql).toContain('COALESCE(taken_at, added_at) DESC')
        expect(index?.sql).toContain('album_id DESC')
        const version = database.handle.prepare('PRAGMA user_version').get() as {
            user_version: number
        }
        expect(version.user_version).toBe(baselineVersion)
    })

    it('全局库首页与 keyset 翻页查询计划不含 TEMP B-TREE', () => {
        const database = createDatabase()
        const now = Date.now()
        const insert = database.handle.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        for (let index = 1; index <= 320; index += 1) {
            const hex = index.toString(16).padStart(8, '0')
            insert.run(
                '0a1b2c3d4e5f',
                index,
                hex,
                '7a3f91c2',
                `7a3f91c2-0a1b2c3d4e5f-${hex}`,
                `0000/${hex}.jpg`,
                `${hex}.jpg`,
                'jpg',
                'image/jpeg',
                'image',
                1024,
                1600,
                1200,
                index % 7 === 0 ? null : now - index,
                now - index,
                index % 50 === 0 ? now : null,
            )
        }

        const sortExpression = 'COALESCE(taken_at, added_at)'
        const selectColumns = `global_id, album_id, seq, filename, kind, width, height, taken_at,
            favorite, ${sortExpression} AS sort_value`
        const firstPageSql = `EXPLAIN QUERY PLAN SELECT ${selectColumns} FROM assets
            WHERE deleted_at IS NULL
            ORDER BY ${sortExpression} DESC, album_id DESC, seq DESC LIMIT ?`
        const nextPageSql = `EXPLAIN QUERY PLAN SELECT ${selectColumns} FROM assets
            WHERE deleted_at IS NULL
              AND (${sortExpression} < ?
                   OR (${sortExpression} = ? AND (album_id < ? OR (album_id = ? AND seq < ?))))
            ORDER BY ${sortExpression} DESC, album_id DESC, seq DESC LIMIT ?`

        const firstPlan = (
            database.handle.prepare(firstPageSql).all(60) as { detail: string }[]
        ).map((row) => row.detail)
        const nextPlan = (
            database.handle
                .prepare(nextPageSql)
                .all(now, now, '0a1b2c3d4e5f', '0a1b2c3d4e5f', 200, 60) as {
                detail: string
            }[]
        ).map((row) => row.detail)

        for (const plan of [firstPlan, nextPlan]) {
            const details = plan.join('\n')
            expect(details).toContain('assets_library_cursor_idx')
            expect(details).not.toContain('TEMP B-TREE')
        }
    })
})
