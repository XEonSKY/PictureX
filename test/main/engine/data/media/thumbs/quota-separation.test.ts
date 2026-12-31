import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { putThumb } from '../../../../../../src/main/data/media/thumbs/cache.ts'
import { compactThumbPacks } from '../../../../../../src/main/data/media/thumbs/gc.ts'
import { ensureThumbnailCapacity } from '../../../../../../src/main/data/media/thumbs/quota.ts'
import {
    resetThumbAccesses,
    recordThumbAccess,
} from '../../../../../../src/main/data/media/thumbs/access-lru.ts'
import { thumbPackPath } from '../../../../../../src/main/data/media/thumbs/paths.ts'
import { invalidateFdPool } from '../../../../../../src/main/data/io/fd-pool.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../../../src/main/data/database/thumbs.ts'
import { invalidateThumbIndex } from '../../../../../../src/main/data/media/thumbs/thumb-index.ts'

const dirs: string[] = []

afterEach(async () => {
    resetThumbAccesses()
    await invalidateFdPool()
    closeAllThumbsDatabases()
    invalidateThumbIndex()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('缩略图配额淘汰与压缩分离', () => {
    it('淘汰只删索引并保护最近访问，pack 死字节交给后台 GC', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-quota-'))
        dirs.push(root)
        const cacheRoot = join(root, 'cache')
        const dataDir = root
        for (let seq = 1; seq <= 3; seq += 1) {
            await putThumb({
                cacheRoot,
                albumId: 1,
                assetSeq: seq,
                size: 540,
                data: Buffer.alloc(64 * 1024, seq),
                fingerprint: `f-${String(seq)}`,
            })
        }
        resetThumbAccesses()
        // seq 1 刚被访问，不应在配额淘汰中被选走。
        recordThumbAccess(cacheRoot, 1, 1, 540)
        const packBefore = statSync(thumbPackPath(cacheRoot, 540, 0)).size
        const allowed = await ensureThumbnailCapacity(cacheRoot, 100 * 1024, 1024)
        expect(allowed).toBe(true)
        const rows = openThumbsCacheDatabase(cacheRoot)
            .prepare('SELECT asset_seq FROM thumbs WHERE album_id = 1 ORDER BY asset_seq')
            .all() as { asset_seq: number }[]
        expect(rows.map((row) => row.asset_seq)).toEqual([1])
        // 淘汰路径不得同步重写 pack。
        expect(statSync(thumbPackPath(cacheRoot, 540, 0)).size).toBe(packBefore)
        const compacted = await compactThumbPacks(dataDir)
        expect(compacted.bytes).toBeGreaterThan(0)
        const afterRows = openThumbsCacheDatabase(cacheRoot)
            .prepare('SELECT COUNT(*) AS count FROM thumbs WHERE album_id = 1')
            .get() as { count: number }
        expect(afterRows.count).toBe(1)
    })
})
