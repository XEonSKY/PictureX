import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppDatabase } from '../../../../src/main/data/database'
import { openPixivDatabase } from '../../../helpers/pixiv-test-db'
import { upgradePixivSchema } from '../../../../src/main/domain/pixiv/schema.ts'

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
 * 读取表列名。
 *
 * @param db 应用数据库
 * @param table 表名
 * @returns 列名数组
 */
function columnNames(db: AppDatabase, table: string): string[] {
    const rows = db.handle.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]
    return rows.map((row) => row.name)
}

/**
 * 构造只有旧结构的内存库。
 *
 * @returns 仅含 handle 的数据库替身
 */
function createLegacyDatabase(): AppDatabase {
    const handle = new DatabaseSync(':memory:')
    handle.exec(`
        CREATE TABLE pixiv_illusts (
            id TEXT PRIMARY KEY
        );
        CREATE TABLE pixiv_links (
            album_id TEXT NOT NULL,
            asset_seq INTEGER NOT NULL,
            illust_id TEXT NOT NULL,
            page_index INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (album_id, asset_seq)
        );
    `)
    handle.prepare('INSERT INTO pixiv_illusts (id) VALUES (?)').run('1')
    handle.prepare('INSERT INTO pixiv_illusts (id) VALUES (?)').run('2')
    handle
        .prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        )
        .run('a', 1, '1', 0)
    return { handle } as unknown as AppDatabase
}

describe('Pixiv schema v2', () => {
    it('新建表包含来源与本地出现时间列', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-schema-'))
        database = openPixivDatabase(join(workDir, 'app.db'))
        expect(columnNames(database, 'pixiv_illusts')).toEqual(
            expect.arrayContaining([
                'origin',
                'has_local_ever',
                'local_first_seen_at',
                'local_last_seen_at',
            ]),
        )
        expect(columnNames(database, 'pixiv_tags')).toContain('cover_source')
        expect(columnNames(database, 'pixiv_authors')).toContain('status')
    })

    it('旧库的作者与标签资料表幂等补齐扩展列，旧封面来源保持为空', () => {
        const legacy = createLegacyDatabase()
        legacy.handle.exec(`
            CREATE TABLE pixiv_authors (
                user_id TEXT PRIMARY KEY,
                user_name TEXT NOT NULL DEFAULT '',
                fetched_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE pixiv_tags (
                tag TEXT PRIMARY KEY,
                translated_name TEXT NOT NULL DEFAULT '',
                fetched_at INTEGER NOT NULL DEFAULT 0,
                cover_url TEXT
            );
        `)
        legacy.handle
            .prepare('INSERT INTO pixiv_tags (tag, cover_url) VALUES (?, ?)')
            .run('舊', 'https://i.pximg.net/old-search.jpg')
        upgradePixivSchema(legacy)
        upgradePixivSchema(legacy)
        expect(columnNames(legacy, 'pixiv_authors')).toContain('status')
        expect(columnNames(legacy, 'pixiv_tags')).toContain('cover_source')
        const tag = legacy.handle
            .prepare('SELECT cover_source FROM pixiv_tags WHERE tag = ?')
            .get('舊') as { cover_source: string }
        expect(tag.cover_source).toBe('')
        const author = legacy.handle
            .prepare("SELECT status FROM pixiv_authors WHERE user_id = 'none'")
            .get() as { status: string } | undefined
        expect(author).toBeUndefined()
        legacy.handle.prepare("INSERT INTO pixiv_authors (user_id) VALUES ('1')").run()
        expect(
            (
                legacy.handle
                    .prepare("SELECT status FROM pixiv_authors WHERE user_id = '1'")
                    .get() as { status: string }
            ).status,
        ).toBe('ok')
        legacy.handle.close()
    })

    it('旧库补列后回填仍被链接引用的作品', () => {
        const legacy = createLegacyDatabase()
        upgradePixivSchema(legacy)
        expect(columnNames(legacy, 'pixiv_illusts')).toEqual(
            expect.arrayContaining([
                'origin',
                'has_local_ever',
                'local_first_seen_at',
                'local_last_seen_at',
            ]),
        )
        const linked = legacy.handle
            .prepare('SELECT origin, has_local_ever FROM pixiv_illusts WHERE id = ?')
            .get('1') as { origin: string; has_local_ever: number }
        expect(linked).toEqual({ origin: 'local', has_local_ever: 1 })
        const onlineOnly = legacy.handle
            .prepare('SELECT has_local_ever FROM pixiv_illusts WHERE id = ?')
            .get('2') as { has_local_ever: number }
        expect(onlineOnly.has_local_ever).toBe(0)

        // 链接仍在但标记被清（早期版本只写链接不写标记）：再启动一次必须补回来。
        legacy.handle.prepare('UPDATE pixiv_illusts SET has_local_ever = 0 WHERE id = ?').run('1')
        upgradePixivSchema(legacy)
        const repaired = legacy.handle
            .prepare('SELECT has_local_ever FROM pixiv_illusts WHERE id = ?')
            .get('1') as { has_local_ever: number }
        expect(repaired.has_local_ever).toBe(1)

        // 链接被真的删除后不再算本地存在：标记保持清空。
        legacy.handle.prepare("DELETE FROM pixiv_links WHERE illust_id = '1'").run()
        legacy.handle.prepare('UPDATE pixiv_illusts SET has_local_ever = 0 WHERE id = ?').run('1')
        upgradePixivSchema(legacy)
        const removed = legacy.handle
            .prepare('SELECT has_local_ever FROM pixiv_illusts WHERE id = ?')
            .get('1') as { has_local_ever: number }
        expect(removed.has_local_ever).toBe(0)
        legacy.handle.close()
    })

    it('已删除作品的占位行与占位关联不会被回填为本地存在', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-schema-'))
        database = openPixivDatabase(join(workDir, 'app.db'))
        database.handle
            .prepare(
                `INSERT INTO pixiv_illusts (id, title, page_count, updated_at, status, has_local_ever)
                 VALUES ('9001', '', 1, 100, 'missing', 0)`,
            )
            .run()
        database.handle
            .prepare(
                `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
                 VALUES ('album1', 1, '9001', 0)`,
            )
            .run()

        upgradePixivSchema(database)

        expect(
            database.handle
                .prepare("SELECT has_local_ever FROM pixiv_illusts WHERE id = '9001'")
                .get(),
        ).toEqual({ has_local_ever: 0 })
    })
})
