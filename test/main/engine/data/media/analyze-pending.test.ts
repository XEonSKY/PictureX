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
import { countPendingAnalysis } from '../../../../../src/main/data/media/analyze-task.ts'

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
    it('缺少缩略图或图片缺少 pHash 才计入待分析，已就绪的视频不重复分析', () => {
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
            VALUES (${String(albumId)}, 2, 256, 0, 'ready', 1), (${String(albumId)}, 4, 256, 0, 'ready', 1);
        `)

        // seq1 无缩略图；seq3 有缩略图索引但缺 pHash；seq2 与 seq4 已就绪。
        expect(countPendingAnalysis(database, albumId, join(dir, 'cache'))).toBe(2)

        thumbs.handle.exec(`
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (${String(albumId)}, 1, 256, 0, 'ready', 1), (${String(albumId)}, 3, 256, 0, 'ready', 1);
        `)
        expect(countPendingAnalysis(database, albumId, join(dir, 'cache'))).toBe(1)
    })
})
