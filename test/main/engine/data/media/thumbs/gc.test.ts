import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    compactThumbPack,
    thumbPackRevision,
} from '../../../../../../src/main/data/media/thumbs/gc.ts'
import { putThumb } from '../../../../../../src/main/data/media/thumbs/cache.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../../../src/main/data/database/thumbs.ts'

const dirs: string[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('thumbPackRevision', () => {
    it('pack 缺失时返回 missing', () => {
        expect(thumbPackRevision(null)).toBe('missing')
    })

    it('大小或 mtime 变化时版本键变化', () => {
        expect(thumbPackRevision({ size: 100, mtimeMs: 1 })).not.toBe(
            thumbPackRevision({ size: 100, mtimeMs: 2 }),
        )
        expect(thumbPackRevision({ size: 100, mtimeMs: 1 })).not.toBe(
            thumbPackRevision({ size: 101, mtimeMs: 1 }),
        )
    })

    it('相同物理状态得到相同版本键', () => {
        expect(thumbPackRevision({ size: 8, mtimeMs: 12 })).toBe(
            thumbPackRevision({ size: 8, mtimeMs: 12 }),
        )
    })
})

describe('compactThumbPack', () => {
    it('重写 pack 后保留被引用条目的 ready 索引行', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-compact-'))
        dirs.push(dir)
        const cacheRoot = join(dir, 'cache')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 1,
            size: 540,
            data: Buffer.from('first-thumb'),
            fingerprint: 'f1',
        })
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 1,
            size: 540,
            data: Buffer.from('second-thumb'),
            fingerprint: 'f2',
        })
        const db = openThumbsCacheDatabase(cacheRoot)
        expect((db.prepare('SELECT COUNT(*) AS n FROM thumbs').get() as { n: number }).n).toBe(1)
        await compactThumbPack(cacheRoot, 540)
        expect((db.prepare('SELECT COUNT(*) AS n FROM thumbs').get() as { n: number }).n).toBe(1)
        const row = db
            .prepare(
                'SELECT offset, length FROM thumbs WHERE album_id = 1 AND asset_seq = 1 AND size = 540',
            )
            .get() as { offset: number; length: number }
        expect(row.offset).toBeGreaterThanOrEqual(8)
        expect(row.length).toBeGreaterThan(0)
    })
})
