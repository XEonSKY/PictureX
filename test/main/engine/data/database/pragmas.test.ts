import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    baselineVersion,
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/data/database/index.ts'
import { baselineFingerprint, baselineSql } from '../../../../../src/main/data/database/schema.ts'

let workDir: string | undefined
let db: AppDatabase | undefined

afterEach(() => {
    db?.close()
    db = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('数据库 PRAGMA 与版本契约', () => {
    it('app.db 默认 WAL、外键开启、同步 NORMAL、忙等 5000ms', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-pragma-'))
        db = openAppDatabase(join(workDir, 'app.db'))
        const journal = db.handle.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        const foreignKeys = db.handle.prepare('PRAGMA foreign_keys').get() as {
            foreign_keys: number
        }
        const synchronous = db.handle.prepare('PRAGMA synchronous').get() as {
            synchronous: number
        }
        const busy = db.handle.prepare('PRAGMA busy_timeout').get() as { timeout: number }
        expect(journal.journal_mode).toBe('wal')
        expect(foreignKeys.foreign_keys).toBe(1)
        expect(synchronous.synchronous).toBe(1)
        expect(busy.timeout).toBe(5000)
    })

    it('baselineVersion 固定为 0 且结构指纹写入 kv', () => {
        expect(baselineVersion).toBe(0)
        expect(baselineFingerprint).toBe(
            createHash('sha256').update(baselineSql).digest('hex').slice(0, 16),
        )
        workDir = mkdtempSync(join(tmpdir(), 'picturex-pragma-'))
        db = openAppDatabase(join(workDir, 'app.db'))
        const row = db.handle
            .prepare("SELECT value FROM kv WHERE key = 'schema_fingerprint'")
            .get() as { value: string } | undefined
        expect(row?.value).toBe(baselineFingerprint)
    })

    it('不再创建 vectors.db 与 sync.db', () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-pragma-'))
        db = openAppDatabase(join(workDir, 'app.db'))
        db.close()
        db = undefined
        expect(existsSync(join(workDir, 'vectors.db'))).toBe(false)
        expect(existsSync(join(workDir, 'sync.db'))).toBe(false)
    })
})
