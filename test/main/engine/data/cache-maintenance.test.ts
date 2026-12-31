import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    cleanupOrphanCacheFiles,
    isOrphanCacheFileName,
} from '../../../../src/main/system/cache-maintenance.ts'

const dirs: string[] = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('派生缓存孤儿清理', () => {
    it('只删除陈旧的临时文件，不触碰缓存库、WAL 与正常 pack', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-cache-clean-'))
        dirs.push(root)
        const thumbs = join(root, 'thumbs')
        mkdirSync(thumbs)
        const orphan = join(thumbs, '256px.0.pack.compact-1-2')
        const fresh = join(thumbs, '256px.0.pack.tmp')
        const pack = join(thumbs, '256px.0.pack')
        const wal = join(thumbs, 'thumbs.cache.db-wal')
        writeFileSync(orphan, 'old')
        writeFileSync(fresh, 'new')
        writeFileSync(pack, 'live')
        writeFileSync(wal, 'wal')
        const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
        utimesSync(orphan, old, old)
        utimesSync(pack, old, old)
        utimesSync(wal, old, old)
        expect(isOrphanCacheFileName('a.pack.compact-1-2')).toBe(true)
        expect(isOrphanCacheFileName('thumbs.cache.db-wal')).toBe(false)
        const result = await cleanupOrphanCacheFiles(root)
        expect(result).toEqual({ removed: 1, bytes: 3 })
        expect(isOrphanCacheFileName(pack)).toBe(false)
    })
})
