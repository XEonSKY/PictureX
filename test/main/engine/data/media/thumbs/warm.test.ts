import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { createAlbumPackage } from '../../../../../../src/main/engine/data/album/index.ts'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../../src/main/engine/data/database/index.ts'
import {
    getThumb,
    thumbPackPath,
} from '../../../../../../src/main/engine/data/media/thumbs/cache.ts'
import {
    purgeAlbumThumbnails,
    warmAlbumThumbnails,
} from '../../../../../../src/main/engine/data/media/thumbs/warm.ts'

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

/**
 * 创建临时相册、数据库与若干 JPEG 资产。
 *
 * @param assetCount 资产数量，默认 1
 * @returns 数据目录
 */
async function setup(assetCount = 1): Promise<string> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-warm-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '预热', id: albumId })
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '预热', 2, 0, '{}', 'online', 1, 1)`,
    ).run(albumId, root)

    const jpeg = await sharp({
        create: { width: 32, height: 24, channels: 3, background: { r: 200, g: 120, b: 40 } },
    })
        .jpeg()
        .toBuffer()
    const insert = db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, taken_at, added_at)
         VALUES (?, ?, ?, '7a3f91c2', ?, ?, ?, 'jpg', 'image/jpeg',
            'image', ?, 32, 24, 1, 1)`,
    )
    for (let seq = 1; seq <= assetCount; seq += 1) {
        const hex = seq.toString(16).padStart(8, '0')
        const target = join(album.mediaRootPath, '0000', `${hex}.jpg`)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, jpeg)
        insert.run(
            albumId,
            seq,
            hex,
            `7a3f91c2-${albumId}-${hex}`,
            `0000/${hex}.jpg`,
            `${hex}.jpg`,
            jpeg.length,
        )
    }
    return workDir
}

describe('缩略图预热与清理', () => {
    it('预热写入缩略图索引与 pack，清理删除索引', async () => {
        const root = await setup()
        const db = database as AppDatabase
        const first = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
        })
        expect(first.queued).toBe(1)
        const row = db
            .prepare(
                'SELECT state FROM thumbs.thumb_index WHERE album_id = ? AND asset_seq = 1 AND size = 256',
            )
            .get(albumId) as { state: string } | undefined
        expect(row?.state).toBe('ready')
        expect(existsSync(thumbPackPath(join(root, 'cache'), 256))).toBe(true)

        const second = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
        })
        expect(second.queued).toBe(0)

        // 超量序号被截断到 500，不会让 SQL 变量数超限。
        const huge = Array.from({ length: 10_000 }, (_unused, index) => index + 1)
        const truncated = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
            seqs: huge,
        })
        expect(truncated.queued).toBe(0)

        const purged = await purgeAlbumThumbnails(db, root, albumId)
        expect(purged.removed).toBe(1)
        const count = db
            .prepare('SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ?')
            .get(albumId) as { count: number }
        expect(count.count).toBe(0)
    })

    it('按序号预热 1024 档并跳过未列出的资产', async () => {
        const root = await setup()
        const db = database as AppDatabase
        const high = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 1024,
            seqs: [1],
        })
        expect(high.queued).toBe(1)
        const row = db
            .prepare(
                'SELECT state FROM thumbs.thumb_index WHERE album_id = ? AND asset_seq = 1 AND size = 1024',
            )
            .get(albumId) as { state: string } | undefined
        expect(row?.state).toBe('ready')

        const skipped = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 1024,
            seqs: [999],
        })
        expect(skipped.queued).toBe(0)
    })

    it('每处理一条资产回调一次 progress，done 逐条递增', async () => {
        const root = await setup(3)
        const db = database as AppDatabase
        const calls: Array<{ done: number; total: number }> = []
        const result = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
            onProgress: (done, total) => {
                calls.push({ done, total })
            },
        })
        expect(result.stopped).toBe(false)
        expect(calls.map((entry) => entry.done)).toEqual([1, 2, 3])
        expect(calls.every((entry) => entry.total === 3)).toBe(true)
    })

    it('取消信号命中后停止处理剩余资产', async () => {
        const root = await setup(4)
        const db = database as AppDatabase
        const controller = new AbortController()
        const calls: number[] = []
        const result = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
            signal: controller.signal,
            onProgress: (done) => {
                calls.push(done)
                if (done >= 1) {
                    controller.abort()
                }
            },
        })
        expect(result.stopped).toBe(true)
        expect(result.queued).toBeLessThanOrEqual(2)
        expect(calls.length).toBeLessThanOrEqual(2)
    })

    it('进入时已取消则一条都不处理', async () => {
        const root = await setup(2)
        const db = database as AppDatabase
        const controller = new AbortController()
        controller.abort()
        let called = 0
        const result = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
            signal: controller.signal,
            onProgress: () => {
                called += 1
            },
        })
        expect(result).toMatchObject({ queued: 0, failed: 0, stopped: true })
        expect(called).toBe(0)
    })

    it('超过批次大小后跨资产批量落盘，缩略图全部可读', async () => {
        const root = await setup(20)
        const db = database as AppDatabase
        const result = await warmAlbumThumbnails({
            database: db,
            dataDir: root,
            albumId,
            size: 256,
        })
        expect(result).toMatchObject({ queued: 20, failed: 0, stopped: false })
        const row = db
            .prepare(
                'SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND size = 256 AND state = ?',
            )
            .get(albumId, 'ready') as { count: number }
        expect(row.count).toBe(20)
        const pack = db
            .prepare(
                'SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND size = 256',
            )
            .get(albumId) as { count: number }
        expect(pack.count).toBe(20)
        const thumb = await getThumb(db, root, albumId, 20, 256)
        expect(thumb !== null && thumb.length > 0).toBe(true)
    })
})
