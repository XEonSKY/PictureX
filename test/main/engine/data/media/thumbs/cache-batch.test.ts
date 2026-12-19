import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../../src/main/engine/data/database/index.ts'
import {
    getThumb,
    putThumbBatch,
} from '../../../../../../src/main/engine/data/media/thumbs/cache.ts'
import { listThumbEntries } from '../../../../../../src/main/engine/data/media/thumbs/pack.ts'
import { thumbPackPath } from '../../../../../../src/main/engine/data/media/thumbs/paths.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('putThumbBatch', () => {
    it('一次写入多张缩略图，索引与 pack 条目一致且可读', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-thumb-batch-'))
        const db = openAppDatabase(join(workDir, 'app.db'))
        database = db
        const items = [
            { assetSeq: 1, data: Buffer.from([1, 2, 3]), fingerprint: 'a' },
            { assetSeq: 2, data: Buffer.from([4, 5, 6, 7]), fingerprint: 'b' },
            { assetSeq: 3, data: Buffer.from([8]), fingerprint: 'c' },
        ]
        const rows = await putThumbBatch({
            database: db,
            cacheRoot: workDir,
            albumId,
            size: 256,
            items,
            now: 123,
        })
        expect(rows).toHaveLength(3)
        expect(rows.map((row) => row.entry.length)).toEqual([3, 4, 1])
        expect(rows[0]?.entry.offset).toBeLessThan(rows[1]?.entry.offset ?? 0)
        const indexed = db
            .prepare(
                'SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND size = 256 AND state = ?',
            )
            .get(albumId, 'ready') as { count: number }
        expect(indexed.count).toBe(3)
        expect((await listThumbEntries(thumbPackPath(workDir, 256))).length).toBe(3)
        expect(await getThumb(db, workDir, albumId, 1, 256)).toEqual(Buffer.from([1, 2, 3]))
        expect(await getThumb(db, workDir, albumId, 2, 256)).toEqual(Buffer.from([4, 5, 6, 7]))
        expect(await getThumb(db, workDir, albumId, 3, 256)).toEqual(Buffer.from([8]))
        expect(
            await putThumbBatch({
                database: db,
                cacheRoot: workDir,
                albumId,
                size: 256,
                items: [],
            }),
        ).toEqual([])
    })

    it('重复 assetSeq 走 upsert，后写覆盖先写', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-thumb-batch-'))
        const db = openAppDatabase(join(workDir, 'app.db'))
        database = db
        await putThumbBatch({
            database: db,
            cacheRoot: workDir,
            albumId,
            size: 64,
            items: [{ assetSeq: 7, data: Buffer.from([1]), fingerprint: 'old' }],
        })
        await putThumbBatch({
            database: db,
            cacheRoot: workDir,
            albumId,
            size: 64,
            items: [
                { assetSeq: 7, data: Buffer.from([2, 2]), fingerprint: 'new' },
                { assetSeq: 8, data: Buffer.from([3, 3, 3]), fingerprint: 'x' },
            ],
        })
        expect(await getThumb(db, workDir, albumId, 7, 64)).toEqual(Buffer.from([2, 2]))
        expect(await getThumb(db, workDir, albumId, 8, 64)).toEqual(Buffer.from([3, 3, 3]))
        const count = db
            .prepare(
                'SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND size = 64',
            )
            .get(albumId) as { count: number }
        expect(count.count).toBe(2)
    })
})
