import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import {
    acquireAlbumLock,
    cleanupStaleLocks,
    heartbeatAlbumLock,
    listAlbumLocks,
    readAlbumLock,
    releaseAlbumLock,
} from '../../../../../src/main/data/locks/locks.ts'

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
        const base = 1_700_000_000_000
        const first = acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: base })
        const second = acquireAlbumLock(db, albumId, {
            kind: 'import',
            taskId: 't1',
            now: base + 1000,
        })
        expect(second).toEqual(first)
    })

    it('过期锁可被清理并重新获取', () => {
        const db = createDatabase()
        const base = 1_700_000_000_000
        acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: base, ttlMs: 1000 })
        expect(cleanupStaleLocks(db, { now: base + 2000, ttlMs: 1000 })).toBe(1)
        expect(listAlbumLocks(db)).toHaveLength(0)
        expect(() =>
            acquireAlbumLock(db, albumId, { kind: 'compaction', now: base + 2000 }),
        ).not.toThrow()
    })

    it('心跳刷新获取时间，长任务不会被判成陈旧锁', () => {
        const db = createDatabase()
        const base = 1_700_000_000_000
        const heartbeatAt = base + 29 * 60_000
        acquireAlbumLock(db, albumId, { kind: 'import', taskId: 't1', now: base })
        // 30 分钟后原本已超过默认 TTL，被别的任务抢先。
        expect(heartbeatAlbumLock(db, albumId, 't1', heartbeatAt)).toBe(true)
        expect(readAlbumLock(db, albumId)?.acquiredAt).toBe(heartbeatAt)
        expect(cleanupStaleLocks(db, { now: heartbeatAt })).toBe(0)
        // 只有持锁任务能刷新：任务 ID 不符或锁已不存在时返回 false。
        expect(heartbeatAlbumLock(db, albumId, 'other', base + 30 * 60_000)).toBe(false)
        expect(heartbeatAlbumLock(db, albumId, 't1', base + 30 * 60_000)).toBe(true)
        releaseAlbumLock(db, albumId, 't1')
        expect(heartbeatAlbumLock(db, albumId, 't1', base + 30 * 60_000)).toBe(false)
    })
})
