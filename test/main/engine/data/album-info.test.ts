import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { pixivDatabaseSchemaSql } from '../../../../src/main/data/database/pixiv-schema.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../src/main/data/database/thumbs.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import { readAlbumInfoStats } from '../../../../src/main/domain/album-info.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    closeAllThumbsDatabases()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/** 插入一张带有 256 档就绪缩略图的资产行。 */
function markThumbReady(dataDir: string, albumId: number, seq: number): void {
    openThumbsCacheDatabase(dataDir)
        .prepare(
            `INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
             VALUES (?, ?, 256, 0, 'ready', 1)`,
        )
        .run(albumId, seq)
}

describe('相册信息统计', () => {
    it('按分析完成条件与本地 Pixiv 资料覆盖分别计数', () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-album-info-'))
        dirs.push(dataDir)
        const database = openAppDatabase(join(dataDir, 'app.db'))
        databases.push(database)
        const albumPath = join(dataDir, 'albums', 'demo')
        const albumId = insertAlbumRecord(database, {
            path: albumPath,
            type: 'normal',
            name: 'Demo',
        })
        createAlbumPackage(albumPath, { name: 'Demo', albumId })
        const store = openAlbumStore(database, albumId)
        store.insertFile({
            file_id: 1,
            storage_key: '123456_p0.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            width: 800,
            height: 600,
        })
        store.updateFileExt(1, { phash: 'hash-1' })
        store.insertFile({
            file_id: 2,
            storage_key: '654321_p0.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 101,
            width: 800,
            height: 600,
        })
        store.insertFile({
            file_id: 3,
            storage_key: '777777_p0.mp4',
            mime: 'video/mp4',
            kind: 'video',
            size: 20,
            added_at: 102,
            width: 1920,
            height: 1080,
        })
        markThumbReady(dataDir, albumId, 1)
        markThumbReady(dataDir, albumId, 3)

        const pixiv = new DatabaseSync(join(dataDir, 'pixiv.db'))
        pixiv.exec(pixivDatabaseSchemaSql)
        pixiv.exec(`
            INSERT INTO pixiv_illusts (illust_id, title, user_name)
            VALUES ('123456', 'A', 'author'), ('654321', 'B', 'author');
        `)
        pixiv.close()

        expect(readAlbumInfoStats(database, albumId, dataDir)).toEqual({
            analyzed: { done: 2, total: 3 },
            localPixiv: { done: 2, total: 3 },
        })
    })
})
