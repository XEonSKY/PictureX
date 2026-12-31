import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAllVideoCacheConnections,
    flushVideoAccesses,
    putVideoPackEntry,
    readVideoPackEntry,
    recentVideoAccessKeys,
    recordVideoAccess,
} from '../../../../../../src/main/data/media/video/cache.ts'
import { openSqliteDatabase } from '../../../../../../src/main/data/database/sqlite.ts'
import {
    VIDEO_CACHE_SCHEMA_VERSION,
    videoCacheSchemaSql,
} from '../../../../../../src/main/data/database/cache-schema.ts'

const dirs: string[] = []

afterEach(() => {
    closeAllVideoCacheConnections()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('视频缓存访问 LRU', () => {
    it('读路径延迟写盘、可批量刷新并暴露最近访问保护键', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-video-access-'))
        dirs.push(dataDir)
        await putVideoPackEntry(dataDir, 'frame', 'hash', 'key', Buffer.from('frame'), 10, 10)
        const reset = openSqliteDatabase(join(dataDir, 'video.cache.db'), { journalMode: 'wal' })
        try {
            reset.prepare("UPDATE frame SET last_access = 0 WHERE source_hash = 'hash'").run()
        } finally {
            reset.close()
        }
        const read = await readVideoPackEntry(dataDir, 'frame', 'hash', 'key')
        expect(read?.toString()).toBe('frame')
        const raw = openSqliteDatabase(join(dataDir, 'video.cache.db'), { readOnly: true })
        try {
            const before = raw
                .prepare("SELECT last_access FROM frame WHERE source_hash = 'hash'")
                .get() as { last_access: number }
            expect(before.last_access).toBe(0)
        } finally {
            raw.close()
        }
        expect(recentVideoAccessKeys().has(`${dataDir}|frame|hash|key`)).toBe(true)
        expect(flushVideoAccesses()).toBe(1)
        const rawAfter = openSqliteDatabase(join(dataDir, 'video.cache.db'), { readOnly: true })
        try {
            const after = rawAfter
                .prepare("SELECT last_access FROM frame WHERE source_hash = 'hash'")
                .get() as { last_access: number }
            expect(after.last_access).toBeGreaterThan(0)
        } finally {
            rawAfter.close()
        }
    })

    it('访问记录容量有上限且淘汰最旧项', () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-video-cap-'))
        dirs.push(dataDir)
        for (let index = 0; index < 20_100; index += 1) {
            recordVideoAccess(dataDir, 'frame', `hash-${String(index)}`, 'key')
        }
        const keys = recentVideoAccessKeys()
        expect(keys.size).toBeLessThanOrEqual(20_000)
        expect(keys.has(`${dataDir}|frame|hash-0|key`)).toBe(false)
        expect(keys.has(`${dataDir}|frame|hash-20099|key`)).toBe(true)
    })

    it('缓存库 WAL 生效而普通库拒绝 WAL', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-wal-'))
        dirs.push(dir)
        const cacheDb = openSqliteDatabase(join(dir, 'video.cache.db'), {
            schema: videoCacheSchemaSql,
            schemaVersion: VIDEO_CACHE_SCHEMA_VERSION,
            journalMode: 'wal',
        })
        try {
            expect(
                (cacheDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string })
                    .journal_mode,
            ).toBe('wal')
        } finally {
            cacheDb.close()
        }
        expect(() => openSqliteDatabase(join(dir, 'app.db'), { journalMode: 'wal' })).toThrow(
            /仅 \*\.cache\.db 允许 WAL/,
        )
    })
})
