import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { baselineSql } from '../../../../src/main/data/database/schema.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('版本兼容边界', () => {
    it('版本与结构指纹匹配时直接返回，不执行建表语句也不扫描 sqlite_master', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-app-db-fast-'))
        dirs.push(dir)
        const path = join(dir, 'app.db')
        const first = openAppDatabase(path)
        first.close()

        const exec = vi.spyOn(DatabaseSync.prototype, 'exec')
        const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
        try {
            const reopened = openAppDatabase(path)
            databases.push(reopened)
            expect(exec).not.toHaveBeenCalledWith(baselineSql)
            expect(prepare.mock.calls.some(([sql]) => String(sql).includes('sqlite_master'))).toBe(
                false,
            )
        } finally {
            exec.mockRestore()
            prepare.mockRestore()
        }
    })

    it('旧结构 app.db 不迁移：原文件备份为 incompatible 后按当前结构重建', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-app-db-'))
        dirs.push(dir)
        const path = join(dir, 'app.db')
        const legacy = new DatabaseSync(path)
        legacy.exec(`
            CREATE TABLE assets (album_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (album_id, seq));
            CREATE TABLE global_tags (id TEXT PRIMARY KEY, name TEXT NOT NULL);
            INSERT INTO global_tags (id, name) VALUES ('tag-1', '旧标签');
        `)
        legacy.close()

        const database = openAppDatabase(path)
        databases.push(database)
        const tables = (
            database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
                name: string
            }[]
        ).map((row) => row.name)
        expect(tables).not.toContain('assets')
        expect(tables).not.toContain('global_tags')
        expect(tables).toContain('albums')
        expect(tables).toContain('kv')

        const backups = readdirSync(dir).filter((name) => name.startsWith('app.db.incompatible-'))
        expect(backups).toHaveLength(1)
        const preserved = new DatabaseSync(join(dir, backups[0] as string), { readOnly: true })
        try {
            const row = preserved
                .prepare('SELECT name FROM global_tags WHERE id = ?')
                .get('tag-1') as { name: string } | undefined
            expect(row?.name).toBe('旧标签')
        } finally {
            preserved.close()
        }
    })
})
