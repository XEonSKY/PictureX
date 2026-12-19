import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    albumDatabaseConnectionCount,
    closeAllAlbumDatabases,
    openAlbumDatabase,
    openAlbumVectorsDatabase,
} from '../../../../../src/main/engine/data/album/album-db.ts'

let workDir: string | undefined

/**
 * 创建临时工作目录。
 *
 * @returns 目录绝对路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-album-db-'))
    return workDir
}

afterEach(() => {
    closeAllAlbumDatabases()
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        workDir = undefined
    }
})

describe('相册库连接', () => {
    it('打开后设置写锁等待并关闭 WAL', () => {
        const dataDir = join(createWorkDir(), '.px')
        const db = openAlbumDatabase(dataDir)

        const busy = db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
        expect(busy.timeout).toBeGreaterThan(0)
        const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        expect(journal.journal_mode).toBe('delete')
        expect(existsSync(join(dataDir, 'index.db'))).toBe(true)
    })

    it('索引与向量分别建表且互不共用文件', () => {
        const dataDir = join(createWorkDir(), '.px')
        const index = openAlbumDatabase(dataDir)
        const vectors = openAlbumVectorsDatabase(dataDir)
        const tablesOf = (db: typeof index): string[] =>
            (
                db
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
                    .all() as unknown as { name: string }[]
            ).map((row) => row.name)

        expect(tablesOf(index)).toEqual(
            expect.arrayContaining(['assets', 'asset_tags', 'meta', 'tags']),
        )
        expect(tablesOf(vectors)).toEqual(expect.arrayContaining(['vector_meta', 'vectors']))
        expect(albumDatabaseConnectionCount()).toBe(2)
    })

    it('同一数据目录复用同一个连接', () => {
        const dataDir = join(createWorkDir(), '.px')
        expect(openAlbumDatabase(dataDir)).toBe(openAlbumDatabase(dataDir))
        expect(albumDatabaseConnectionCount()).toBe(1)
    })

    it('超出上限时按最近最少使用关闭旧连接', () => {
        const base = createWorkDir()
        const dirs = Array.from({ length: 20 }, (_unused, index) =>
            join(base, `album-${String(index)}`),
        )
        for (const dir of dirs) {
            openAlbumDatabase(dir)
        }

        expect(albumDatabaseConnectionCount()).toBeLessThanOrEqual(16)
        // 最近打开的那批仍在缓存里，重复打开不会新建连接。
        for (const dir of dirs.slice(-5)) {
            expect(openAlbumDatabase(dir)).toBe(openAlbumDatabase(dir))
        }
        expect(albumDatabaseConnectionCount()).toBeLessThanOrEqual(16)
    })

    it('重复访问会把连接移到队列末尾', () => {
        const base = createWorkDir()
        const first = join(base, 'first')
        openAlbumDatabase(first)
        for (let index = 0; index < 15; index += 1) {
            openAlbumDatabase(join(base, `fill-${String(index)}`))
        }
        // 此时缓存已满；再访问 first 后打开新库，first 不应被淘汰。
        const firstDb = openAlbumDatabase(first)
        openAlbumDatabase(join(base, 'overflow'))

        expect(openAlbumDatabase(first)).toBe(firstDb)
    })
})
