import { appendFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { putThumb } from '../../../../../../src/main/data/media/thumbs/cache.ts'
import {
    ensureThumbPackIndex,
    invalidateThumbPackHealth,
} from '../../../../../../src/main/data/media/thumbs/integrity.ts'
import { thumbPackPath } from '../../../../../../src/main/data/media/thumbs/paths.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../../../src/main/data/database/thumbs.ts'
import { invalidateThumbIndex } from '../../../../../../src/main/data/media/thumbs/thumb-index.ts'

const dirs: string[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    invalidateThumbIndex()
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('ensureThumbPackIndex 尾部修复', () => {
    it('尾条不完整时只删失效索引行，不重置整个 pack 的缩略图', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-thumb-integrity-'))
        dirs.push(dir)
        const cacheRoot = join(dir, 'cache')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 1,
            size: 256,
            data: Buffer.from('first-thumb'),
            fingerprint: 'f1',
        })
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 2,
            size: 256,
            data: Buffer.from('second-thumb'),
            fingerprint: 'f2',
        })
        const path = thumbPackPath(cacheRoot, 256, 0)
        const validSize = statSync(path).size
        appendFileSync(path, Buffer.from([16, 0, 0, 0, 1, 2]))
        invalidateThumbPackHealth(cacheRoot, 256)

        const health = await ensureThumbPackIndex(cacheRoot, 256)
        expect(health.usable).toBe(true)
        expect(statSync(path).size).toBe(validSize)
        const ready = openThumbsCacheDatabase(cacheRoot)
            .prepare("SELECT COUNT(*) AS count FROM thumbs WHERE size = 256 AND state = 'ready'")
            .get() as { count: number }
        expect(ready.count).toBe(2)
    })
})
