import {
    existsSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    truncateSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAppDatabase } from '../../../../../src/main/engine/data/database/app-db.ts'

let workDir: string | undefined

afterEach(() => {
    vi.restoreAllMocks()
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 建立用例独占的临时目录。
 *
 * @returns 临时目录绝对路径
 */
function tempDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-db-missing-'))
    return workDir
}

/**
 * 读取库中的业务表名，用于确认迁移已经跑完。
 *
 * @param path 数据库路径
 * @returns 表名列表
 */
function tableNames(path: string): string[] {
    const database = openAppDatabase(path)
    const rows = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
        name: string
    }[]
    database.close()
    return rows.map((row) => row.name)
}

describe('app.db 被删除后的恢复', () => {
    it('数据根目录整体不存在时补齐目录并建出完整结构', () => {
        const dir = tempDir()
        const path = join(dir, 'deleted-root', 'app.db')
        // 数据根被用户整体删除后，打开阶段不能因为父目录缺失直接失败。
        expect(existsSync(join(dir, 'deleted-root'))).toBe(false)
        const tables = tableNames(path)
        expect(tables).toContain('albums')
        expect(tables).toContain('assets')
        // 旧缩略图表已从基线移除，索引统一放在数据根的 thumbs.db。
        expect(tables).not.toContain('thumb_cache')
    })

    it('主库被删但残留 WAL/SHM 时先旁置再建空库', () => {
        const dir = tempDir()
        const path = join(dir, 'app.db')
        const first = openAppDatabase(path)
        first
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at)
                 VALUES ('0a1b2c3d4e5f', 'E:/album', '删除用例', 2, 0, '{}', 'online', 1, 1)`,
            )
            .run()
        first.close()

        // 只删主库，留下崩溃时的 -wal/-shm：新库不能回放这些无主日志。
        unlinkSync(path)
        writeFileSync(`${path}-wal`, 'orphan-wal')
        writeFileSync(`${path}-shm`, 'orphan-shm')

        const database = openAppDatabase(path)
        const albums = database.prepare('SELECT COUNT(*) AS count FROM albums').get() as {
            count: number
        }
        expect(albums.count).toBe(0)
        database.close()

        const orphans = readdirSync(dir).filter((name) => name.includes('.orphan-'))
        expect(orphans.length).toBe(2)
    })
})

describe('app.db 被截断后的恢复', () => {
    it('主库被写成垃圾字节时备份为 corrupt 并重建空库', () => {
        const dir = tempDir()
        const path = join(dir, 'app.db')
        const garbage = Buffer.from('这不是一个 SQLite 数据库'.repeat(32))
        writeFileSync(path, garbage)

        const database = openAppDatabase(path)
        const version = database.prepare('PRAGMA user_version').get() as { user_version: number }
        // 应用必须能启动：结构重建完成，数据按预期丢失。
        expect(version.user_version).toBe(0)
        expect(
            database.prepare('SELECT COUNT(*) AS count FROM albums').get() as { count: number },
        ).toEqual({ count: 0 })
        database.close()

        const backup = readdirSync(dir).find((name) => name.includes('.corrupt-'))
        expect(backup).toBeDefined()
        // 现场必须原样保留，供用户事后找回。
        expect(readFileSync(join(dir, backup as string)).equals(garbage)).toBe(true)
    })

    it('主库被截断为 0 字节时按空库重建，结构完整', () => {
        const dir = tempDir()
        const path = join(dir, 'app.db')
        const first = openAppDatabase(path)
        first
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at)
                 VALUES ('0a1b2c3d4e5f', 'E:/album', '截断用例', 2, 0, '{}', 'online', 1, 1)`,
            )
            .run()
        first.close()

        truncateSync(path, 0)
        const tables = tableNames(path)
        expect(tables).toContain('albums')
        // 旧缩略图表已从基线移除，索引统一放在数据根的 thumbs.db。
        expect(tables).not.toContain('thumb_cache')
        // 0 字节是合法空库，没有可保留的坏页，不产生 corrupt 备份。
        expect(readdirSync(dir).some((name) => name.includes('.corrupt-'))).toBe(false)
    })
})
