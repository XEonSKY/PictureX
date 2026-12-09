import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../src/database/index.ts'
import {
    acquireAlbumLock,
    cleanupStaleLocks,
    listAlbumLocks,
    readAlbumLock,
    releaseAlbumLock,
    withAlbumLock,
} from '../../src/locks/locks.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时锁数据库。
 *
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-locks-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('相册锁', () => {
    it('获取与释放', () => {
        const db = createDatabase()
        const lock = acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: 1000 })
        expect(lock).toMatchObject({ albumId, kind: 'import', taskId: 't1', acquiredAt: 1000 })
        expect(readAlbumLock(db, albumId)).toMatchObject({ taskId: 't1' })

        expect(releaseAlbumLock(db, albumId, 'other')).toBe(false)
        expect(releaseAlbumLock(db, albumId, 't1')).toBe(true)
        expect(readAlbumLock(db, albumId)).toBeNull()
    })

    it('同一相册同时只允许一个任务', () => {
        const db = createDatabase()
        acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: 1000 })
        expect(() =>
            acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't2', now: 1001 }),
        ).toThrow('锁定')
        expect(readAlbumLock(db, albumId)?.taskId).toBe('t1')
    })

    it('同一任务重复获取返回原锁', () => {
        const db = createDatabase()
        const first = acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: 1000 })
        const second = acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: 1100 })
        expect(second).toEqual(first)
    })

    it('过期锁可被清理并重新获取', () => {
        const db = createDatabase()
        acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: 1000, ttlMs: 500 })
        expect(cleanupStaleLocks(db, { now: 2000, ttlMs: 500 })).toBe(1)
        expect(listAlbumLocks(db)).toHaveLength(0)
        expect(() => acquireAlbumLock(db, albumId, { kind: 'compaction', now: 2000 })).not.toThrow()
    })

    it('withAlbumLock 在异常后释放锁', async () => {
        const db = createDatabase()
        await expect(
            withAlbumLock(db, albumId, { kind: 'import', taskId: 't1' }, () => {
                throw new Error('失败')
            }),
        ).rejects.toThrow('失败')
        expect(readAlbumLock(db, albumId)).toBeNull()
    })
})
