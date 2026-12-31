import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteDatabase } from '../../../../src/main/data/database/sqlite.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../src/main/data/database/thumbs.ts'
import {
    THUMBS_CACHE_SCHEMA_VERSION,
    thumbsCacheSchemaSql,
} from '../../../../src/main/data/database/cache-schema.ts'

const dirs: string[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('SQLite 结构版本与缩略图格式版本防呆', () => {
    it('使用 schema 时必须显式提供 schemaVersion，版本一致时跳过建表脚本', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-schema-version-'))
        dirs.push(dir)
        const path = join(dir, 'demo.db')
        expect(() =>
            openSqliteDatabase(path, { schema: 'CREATE TABLE IF NOT EXISTS t (x INTEGER)' }),
        ).toThrow(/必须显式提供 schemaVersion/)
        const first = openSqliteDatabase(path, {
            schema: 'CREATE TABLE IF NOT EXISTS t (x INTEGER)',
            schemaVersion: 1,
        })
        try {
            expect(first.schemaApplied).toBe(true)
        } finally {
            first.close()
        }
        const second = openSqliteDatabase(path, {
            schema: 'CREATE TABLE IF NOT EXISTS t (x INTEGER)',
            schemaVersion: 1,
        })
        try {
            expect(second.schemaApplied).toBe(false)
        } finally {
            second.close()
        }
    })

    it('schema 未升级但 thumb_format 版本变化也会清理旧格式行', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-thumb-format-'))
        dirs.push(dir)
        const path = join(dir, 'thumbs.cache.db')
        const seeded = openSqliteDatabase(path, {
            schema: thumbsCacheSchemaSql,
            schemaVersion: THUMBS_CACHE_SCHEMA_VERSION,
            journalMode: 'wal',
        })
        try {
            seeded.prepare("INSERT INTO meta (key, value) VALUES ('thumb_format', 'old')").run()
            seeded
                .prepare(
                    `INSERT INTO thumbs (album_id, asset_seq, size, part, offset, length, crc32,
                        fingerprint, state, last_access, updated_at)
                     VALUES (1, 1, 256, 0, 0, 1, 1, 'f', 'ready', 0, 0)`,
                )
                .run()
            seeded.handle.exec('PRAGMA user_version = 1')
        } finally {
            seeded.close()
        }
        const database = openThumbsCacheDatabase(join(dir, 'cache'))
        expect(database.schemaApplied).toBe(false)
        const count = (
            database.prepare('SELECT COUNT(*) AS count FROM thumbs').get() as { count: number }
        ).count
        expect(count).toBe(0)
        const version = (
            database.prepare("SELECT value FROM meta WHERE key = 'thumb_format'").get() as {
                value: string
            }
        ).value
        expect(version).toBe('webp75')
        const tiers = (
            database.prepare("SELECT value FROM meta WHERE key = 'thumb_tiers'").get() as {
                value: string
            }
        ).value
        expect(tiers).toBe('540x1200')
    })

    it('档位集合变化只清理旧档位行，保留仍在使用的当前档位', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-thumb-tiers-'))
        dirs.push(dir)
        const path = join(dir, 'thumbs.cache.db')
        const seeded = openSqliteDatabase(path, {
            schema: thumbsCacheSchemaSql,
            schemaVersion: THUMBS_CACHE_SCHEMA_VERSION,
            journalMode: 'wal',
        })
        try {
            seeded
                .prepare(
                    "INSERT INTO meta (key, value) VALUES ('thumb_format', 'webp75'), ('thumb_tiers', '64x256')",
                )
                .run()
            seeded
                .prepare(
                    `INSERT INTO thumbs (album_id, asset_seq, size, part, offset, length, crc32,
                        fingerprint, state, last_access, updated_at)
                     VALUES (1, 1, 540, 0, 0, 1, 1, 'f', 'ready', 0, 0),
                            (1, 2, 256, 0, 0, 1, 1, 'f', 'ready', 0, 0)`,
                )
                .run()
        } finally {
            seeded.close()
        }
        const database = openThumbsCacheDatabase(join(dir, 'cache'))
        const sizes = (
            database.prepare('SELECT size FROM thumbs ORDER BY size').all() as { size: number }[]
        ).map((row) => Number(row.size))
        expect(sizes).toEqual([540])
        const tiers = (
            database.prepare("SELECT value FROM meta WHERE key = 'thumb_tiers'").get() as {
                value: string
            }
        ).value
        expect(tiers).toBe('540x1200')
    })
})

describe('beta 中间构建不做结构迁移', () => {
    it('用户库版本不一致时备份旧库并按当前结构重建', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-rebuild-user-'))
        dirs.push(dir)
        const path = join(dir, 'user.db')
        const seeded = openSqliteDatabase(path, {
            schema: 'CREATE TABLE t (x INTEGER); INSERT INTO t (x) VALUES (1)',
            schemaVersion: 1,
        })
        seeded.close()

        const rebuilt = openSqliteDatabase(path, {
            schema: 'CREATE TABLE t (x INTEGER, y INTEGER)',
            schemaVersion: 2,
        })
        try {
            expect(rebuilt.schemaApplied).toBe(true)
            const columns = (
                rebuilt.prepare('PRAGMA table_info(t)').all() as { name: string }[]
            ).map((column) => column.name)
            expect(columns).toEqual(['x', 'y'])
            const count = (
                rebuilt.prepare('SELECT COUNT(*) AS count FROM t').get() as { count: number }
            ).count
            expect(count).toBe(0)
        } finally {
            rebuilt.close()
        }
        const backups = readdirSync(dir).filter((name) => name.startsWith('user.db.incompatible-'))
        expect(backups).toHaveLength(1)
    })

    it('派生缓存库版本不一致时直接重建，不保留备份', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-rebuild-cache-'))
        dirs.push(dir)
        const path = join(dir, 'demo.cache.db')
        const seeded = openSqliteDatabase(path, {
            schema: 'CREATE TABLE old_table (x INTEGER); INSERT INTO old_table (x) VALUES (1)',
            schemaVersion: 1,
            journalMode: 'wal',
        })
        seeded.close()

        const rebuilt = openSqliteDatabase(path, {
            schema: 'CREATE TABLE new_table (x INTEGER)',
            schemaVersion: 2,
            journalMode: 'wal',
        })
        try {
            expect(rebuilt.schemaApplied).toBe(true)
            const tables = (
                rebuilt.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
                    name: string
                }[]
            ).map((row) => row.name)
            expect(tables).toEqual(['new_table'])
        } finally {
            rebuilt.close()
        }
        expect(readdirSync(dir).filter((name) => name.includes('.incompatible-'))).toEqual([])
    })
})
