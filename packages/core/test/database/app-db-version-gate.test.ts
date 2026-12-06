import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase } from '../../src/database/app-db.ts'
import { baselineVersion } from '../../src/database/schema.ts'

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
})
