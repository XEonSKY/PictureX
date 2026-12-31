import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    getAlbumStoreRevision,
    getAlbumTagRevision,
    openAlbumStore,
} from '../../../../../src/main/data/album/album-store.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('相册库写入代次', () => {
    it('扩展字段更新递增资产结构代次，标签写入只递增标签代次', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-album-revision-'))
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
            storage_key: 'a.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
        })

        const structureBefore = getAlbumStoreRevision()
        store.updateFileExt(1, { width: 320, height: 240, phash: 'abcd' })
        const structureAfterExt = getAlbumStoreRevision()
        expect(structureAfterExt).toBeGreaterThan(structureBefore)

        const tagBefore = getAlbumTagRevision()
        const tagId = store.insertTag({
            name: '风景',
            name_key: '风景',
            display_name: '风景',
            created_at: 100,
            updated_at: 100,
        })
        const tagAfterInsert = getAlbumTagRevision()
        expect(tagAfterInsert).toBeGreaterThan(tagBefore)
        expect(getAlbumStoreRevision()).toBe(structureAfterExt)
        store.attachTag(1, tagId, 100)
        expect(getAlbumTagRevision()).toBeGreaterThan(tagAfterInsert)
        expect(getAlbumStoreRevision()).toBe(structureAfterExt)
        store.updateFile(1, { favorite: 1 })
        expect(getAlbumStoreRevision()).toBeGreaterThan(structureAfterExt)
    })
})
