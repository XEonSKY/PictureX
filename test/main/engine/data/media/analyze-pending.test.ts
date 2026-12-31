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
    it('图片以 pHash 判定已分析，缩略图缺失不再触发重算；视频仍要求双档缩略图', () => {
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
            storage_key: 'thumb-evicted.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            phash: 'aa',
            meta_json: '{"_probed":true}',
        })
        store.insertFile({
            file_id: 2,
            storage_key: 'complete.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 101,
            phash: 'bb',
            meta_json: '{"_probed":true}',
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
            meta_json: '{"_probed":true}',
        })
        store.insertFile({
            file_id: 5,
            storage_key: 'partial-video.mp4',
            mime: 'video/mp4',
            kind: 'video',
            size: 10,
            added_at: 104,
            meta_json: '{"_probed":true}',
        })
        const thumbs = openThumbsCacheDatabase(join(dir, 'cache'))
        thumbs.handle.exec(`
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (${String(albumId)}, 2, 540, 0, 'ready', 1), (${String(albumId)}, 2, 1200, 0, 'ready', 1),
                   (${String(albumId)}, 4, 540, 0, 'ready', 1), (${String(albumId)}, 4, 1200, 0, 'ready', 1),
                   (${String(albumId)}, 5, 540, 0, 'ready', 1);
        `)

        // seq1 有 pHash 但缩略图被淘汰：不重算；seq3 无 pHash：待分析；
        // seq4 视频双档就绪：已完成；seq5 视频缺 1200 档：待分析。
        expect(countPendingAnalysis(database, albumId, join(dir, 'cache'))).toBe(2)

        thumbs.handle.exec(`
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (${String(albumId)}, 3, 540, 0, 'ready', 1), (${String(albumId)}, 3, 1200, 0, 'ready', 1),
                   (${String(albumId)}, 5, 1200, 0, 'ready', 1);
        `)
        // seq3 仅有缩略图缺少 pHash，仍需分析；seq5 补齐双档后不再待分析。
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
            thumbMedium: null,
            thumbLarge: null,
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

    it('恢复整册分析时按已完成数上报进度，不从 0 重置', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-analyze-progress-'))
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
            storage_key: 'done.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            phash: 'aa',
            meta_json: '{"_probed":true}',
        })
        store.insertFile({
            file_id: 2,
            storage_key: 'pending.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 101,
        })
        const events: { completed: number; total: number }[] = []
        const taskCenter = {
            progress: (_taskId: string, completed: number, total = 0) => {
                events.push({ completed, total })
                return null
            },
            isCancelled: () => false,
            isTerminal: () => false,
            waitIfPaused: async () => undefined,
        }
        const pool: ComputePoolLike = {
            concurrency: 1,
            run: async <T>() =>
                ({
                    thumbMedium: new Uint8Array([1]),
                    thumbLarge: new Uint8Array([2]),
                    phash: 'bb',
                    width: 10,
                    height: 10,
                    orientation: 1,
                }) as T,
            close: async () => undefined,
        }

        const summary = await analyzeAssets({
            database,
            cacheRoot: join(dir, 'cache'),
            mediaRoot: albumPath,
            albumId,
            pool,
            taskCenter: taskCenter as never,
            taskId: 'task-1',
        })

        expect(summary).toEqual({ analyzed: 1, failed: 0, cancelled: false })
        expect(events[0]).toEqual({ completed: 1, total: 2 })
        expect(events.at(-1)).toEqual({ completed: 2, total: 2 })
    })
})
