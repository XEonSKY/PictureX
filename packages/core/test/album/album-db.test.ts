import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    albumDatabaseConnectionCount,
    closeAllAlbumDatabases,
    openAlbumDatabase,
} from '../../src/album/album-db.ts'
import { isNetworkPath } from '../../src/utils/network-path.ts'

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
    it('打开后设置写锁等待与本地盘 WAL', () => {
        const dataDir = join(createWorkDir(), '.px')
        const db = openAlbumDatabase(dataDir)

        const busy = db.prepare('PRAGMA busy_timeout').get() as { timeout: number }
        expect(busy.timeout).toBeGreaterThan(0)
        const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        expect(journal.journal_mode).toBe('wal')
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

describe('网络路径判定', () => {
    it('识别 UNC 与 POSIX 远端前缀', () => {
        expect(isNetworkPath('\\\\server\\share\\album')).toBe(true)
        expect(isNetworkPath('//server/share/album')).toBe(true)
        expect(isNetworkPath('C:\\Pictures')).toBe(false)
        expect(isNetworkPath('/home/user/pictures')).toBe(false)
    })
})
