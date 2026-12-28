import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { putThumb } from '../../../src/main/data/media/thumbs/cache.ts'
import {
    readLargerThumbForScale,
    readThumbForProtocolConditional,
    thumbFallbackOrder,
} from '../../../src/main/data/media/thumbs/read.ts'
import { thumbPackPath } from '../../../src/main/data/media/thumbs/paths.ts'
import { invalidateThumbIndex } from '../../../src/main/data/media/thumbs/thumb-index.ts'
import { closeAllThumbsDatabases } from '../../../src/main/data/database/thumbs.ts'
import { invalidateFdPool } from '../../../src/main/data/io/fd-pool.ts'

const dirs: string[] = []

afterEach(async () => {
    await invalidateFdPool()
    closeAllThumbsDatabases()
    invalidateThumbIndex()
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('缩略图热读协议路径', () => {
    it('命中 ETag 时返回 not-modified 且不重新读取字节', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-hot-'))
        dirs.push(root)
        const cacheRoot = join(root, 'cache')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 1,
            size: 256,
            data: Buffer.from('thumb-a'),
            fingerprint: 'f1',
        })
        const first = await readThumbForProtocolConditional(cacheRoot, 1, 1, 256, null)
        expect(first?.status).toBe('ok')
        if (!first || first.status !== 'ok') return
        expect(first.data.toString()).toBe('thumb-a')

        const second = await readThumbForProtocolConditional(
            cacheRoot,
            1,
            1,
            256,
            `"${first.revision}"`,
        )
        expect(second).toEqual({
            status: 'not-modified',
            meta: { size: 256, revision: first.revision, fallback: false },
        })
    })

    it('内容重写后 rev 变化，旧 ETag 返回新字节', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-rev-'))
        dirs.push(root)
        const cacheRoot = join(root, 'cache')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 2,
            size: 256,
            data: Buffer.from('old'),
            fingerprint: 'f1',
        })
        const first = await readThumbForProtocolConditional(cacheRoot, 1, 2, 256, null)
        if (!first || first.status !== 'ok') throw new Error('first read failed')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 2,
            size: 256,
            data: Buffer.from('new-content'),
            fingerprint: 'f2',
        })
        const next = await readThumbForProtocolConditional(
            cacheRoot,
            1,
            2,
            256,
            `"${first.revision}"`,
        )
        expect(next?.status).toBe('ok')
        if (!next || next.status !== 'ok') return
        expect(next.data.toString()).toBe('new-content')
        expect(next.revision).not.toBe(first.revision)
    })

    it('pack 缺失时自愈删除失效索引行', async () => {
        const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-missing-'))
        dirs.push(root)
        const cacheRoot = join(root, 'cache')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 3,
            size: 256,
            data: Buffer.from('gone'),
            fingerprint: 'f1',
        })
        // 先加载索引，再移除 pack 模拟外部清理。
        expect((await readThumbForProtocolConditional(cacheRoot, 1, 3, 256, null))?.status).toBe(
            'ok',
        )
        await invalidateFdPool(thumbPackPath(cacheRoot, 256, 0))
        rmSync(thumbPackPath(cacheRoot, 256, 0), { force: true })
        expect(await readThumbForProtocolConditional(cacheRoot, 1, 3, 256, null)).toBeNull()
        const row = (
            (await import('../../../src/main/data/database/thumbs.ts'))
                .openThumbsCacheDatabase(cacheRoot)
                .prepare('SELECT COUNT(*) AS n FROM thumbs WHERE album_id = 1 AND asset_seq = 3')
                .get() as { n: number }
        ).n
        expect(row).toBe(0)
    })

    it('回退顺序与派生缩图优先使用最近的更大档', async () => {
        expect(thumbFallbackOrder(256)).toEqual([1024, 2048, 4096, 64])
        expect(thumbFallbackOrder(64)).toEqual([256, 1024, 2048, 4096])

        const root = mkdtempSync(join(tmpdir(), 'picturex-thumb-derive-'))
        dirs.push(root)
        const cacheRoot = join(root, 'cache')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 4,
            size: 1024,
            data: Buffer.from('large'),
            fingerprint: 'f',
        })
        expect((await readThumbForProtocolConditional(cacheRoot, 1, 4, 256, null))?.status).toBe(
            'ok',
        )
        expect((await readLargerThumbForScale(cacheRoot, 1, 4, 256))?.toString()).toBe('large')
        await putThumb({
            cacheRoot,
            albumId: 1,
            assetSeq: 4,
            size: 256,
            data: Buffer.from('derived-256'),
            fingerprint: 'f',
        })
        // 已有 256 时，派生 64 优先用 256 而不是再次读取 1024。
        expect((await readLargerThumbForScale(cacheRoot, 1, 4, 64))?.toString()).toBe('derived-256')
    })
})
