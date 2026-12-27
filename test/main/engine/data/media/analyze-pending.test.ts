import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../../src/main/data/database/thumbs.ts'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    openAlbumStore,
} from '../../../../../src/main/data/album/album-store.ts'
import {
    analyzeAssets,
    countPendingAnalysis,
} from '../../../../../src/main/data/media/analyze-task.ts'
import type { ComputePoolLike } from '../../../../../src/main/data/jobs/compute-pool.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    closeAllAlbumStores()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('待分析资产统计', () => {
    it('缺少任一缩略图档位或图片缺少 pHash 才计入待分析，双档就绪的视频不重复分析', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-analyze-pending-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumPath = join(dir, 'albums', 'demo')
        const albumId = insertAlbumRecord(database, {
            path: albumPath,
            type: 'normal',
            name: 'Demo',
        })
        createAlbumPackage(albumPath, { name: 'Demo', albumId })
        const store = openAlbumStore(database, albumId)
        store.insertFile({
            file_id: 1,
            storage_key: 'no-thumb.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            phash: 'aa',
        })
        store.insertFile({
            file_id: 2,
            storage_key: 'complete.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 101,
            phash: 'bb',
        })
        store.insertFile({
            file_id: 3,
            storage_key: 'no-hash.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 102,
        })
        store.insertFile({
            file_id: 4,
            storage_key: 'ready-video.mp4',
            mime: 'video/mp4',
            kind: 'video',
            size: 10,
            added_at: 103,
        })
        const thumbs = openThumbsCacheDatabase(join(dir, 'cache'))
        thumbs.handle.exec(`
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (${String(albumId)}, 2, 256, 0, 'ready', 1), (${String(albumId)}, 2, 64, 0, 'ready', 1),
                   (${String(albumId)}, 4, 256, 0, 'ready', 1), (${String(albumId)}, 4, 64, 0, 'ready', 1);
        `)

        // seq1 无缩略图；seq3 无缩略图且缺 pHash；seq2、seq4 双档就绪。
        expect(countPendingAnalysis(database, albumId, join(dir, 'cache'))).toBe(2)

        thumbs.handle.exec(`
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (${String(albumId)}, 1, 256, 0, 'ready', 1), (${String(albumId)}, 1, 64, 0, 'ready', 1),
                   (${String(albumId)}, 3, 256, 0, 'ready', 1), (${String(albumId)}, 3, 64, 0, 'ready', 1);
        `)
        // seq1 已双档就绪；seq3 仅有缩略图缺少 pHash，仍需分析。
        expect(countPendingAnalysis(database, albumId, join(dir, 'cache'))).toBe(1)
    })
})

describe('分析结果落库', () => {
    it('worker 三项派生全空时计为失败而不是成功', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-analyze-empty-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumPath = join(dir, 'albums', 'demo')
        const albumId = insertAlbumRecord(database, {
            path: albumPath,
            type: 'normal',
            name: 'Demo',
        })
        createAlbumPackage(albumPath, { name: 'Demo', albumId })
        openAlbumStore(database, albumId).insertFile({
            file_id: 1,
            storage_key: 'broken.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            width: 10,
            height: 10,
        })
        const emptyResult = {
            thumb: null,
            thumbSmall: null,
            phash: null,
            width: 10,
            height: 10,
            orientation: 1,
        }
        const pool: ComputePoolLike = {
            concurrency: 1,
            run: async <T>() => emptyResult as T,
            close: async () => undefined,
        }

        const summary = await analyzeAssets({
            database,
            cacheRoot: join(dir, 'cache'),
            mediaRoot: albumPath,
            albumId,
            pool,
        })

        expect(summary).toEqual({ analyzed: 0, failed: 1, cancelled: false })
    })
})
