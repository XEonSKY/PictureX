import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase } from '../../../../../src/main/engine/data/database/app-db.ts'
import { baselineVersion } from '../../../../../src/main/engine/data/database/schema.ts'

let dir: string | undefined

afterEach(() => {
    if (dir) {
        rmSync(dir, { recursive: true, force: true })
        dir = undefined
    }
})

describe('数据库结构闸', () => {
    it('旧结构库直接备份并重建，不做迁移', () => {
        dir = mkdtempSync(join(tmpdir(), 'picturex-db-incompatible-'))
        const path = join(dir, 'app.db')
        const db = new DatabaseSync(path)
        db.exec('PRAGMA user_version = 999')
        db.exec('CREATE TABLE legacy_only (id TEXT PRIMARY KEY)')
        db.close()

        const database = openAppDatabase(path)
        const version = database.handle.prepare('PRAGMA user_version').get() as {
            user_version: number
        }
        expect(version.user_version).toBe(baselineVersion)
        const legacy = database.handle
            .prepare(
                "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'legacy_only'",
            )
            .get()
        expect(legacy).toBeUndefined()
        database.close()

        expect(readdirSync(dir).some((name) => name.startsWith('app.db.incompatible-'))).toBe(true)
        expect(existsSync(path)).toBe(true)
    })

    it('重建后恢复相册形态、数据目录与运行期字段', () => {
        dir = mkdtempSync(join(tmpdir(), 'picturex-db-restore-'))
        const path = join(dir, 'app.db')
        const legacy = new DatabaseSync(path)
        legacy.exec('PRAGMA user_version = 999')
        legacy.exec(
            `CREATE TABLE albums (
                id TEXT PRIMARY KEY, root_path TEXT NOT NULL, name TEXT NOT NULL,
                format_version INTEGER NOT NULL, cover_seq INTEGER, pixiv_mode INTEGER,
                kind TEXT NOT NULL, data_dir TEXT NOT NULL
            )`,
        )
        legacy
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, cover_seq,
                    pixiv_mode, kind, data_dir)
                 VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
            )
            .run('a1b2c3d4e5f6', join(dir ?? '', 'pics'), '关联图库', 7, 1, 'linked', '')
        legacy.close()

        const database = openAppDatabase(path)
        const row = database
            .prepare(
                `SELECT kind, data_dir, pixiv_mode, cover_seq FROM albums WHERE id = 'a1b2c3d4e5f6'`,
            )
            .get() as {
            kind: string
            data_dir: string
            pixiv_mode: number
            cover_seq: number | null
        }
        database.close()

        expect(row.kind).toBe('linked')
        // 备份里没有数据目录时按「数据根/link/<id>」推导，避免恢复成空壳相册。
        expect(row.data_dir).toBe(join(dir, 'link', 'a1b2c3d4e5f6'))
        expect(row.pixiv_mode).toBe(1)
        expect(row.cover_seq).toBe(7)
    })
})
