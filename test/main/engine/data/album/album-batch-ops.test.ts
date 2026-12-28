import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    openAlbumStore,
} from '../../../../../src/main/data/album/album-store.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) database.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function createStore() {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-album-batch-'))
    dirs.push(dir)
    const database = openAppDatabase(join(dir, 'app.db'))
    databases.push(database)
    const albumPath = join(dir, 'albums', 'demo')
    const albumId = insertAlbumRecord(database, { path: albumPath, type: 'normal', name: 'Demo' })
    createAlbumPackage(albumPath, { name: 'Demo', albumId })
    return openAlbumStore(database, albumId)
}

describe('相册批量读写接口', () => {
    it('按主键读取、批量收藏与标签 COUNT 均只作用于目标行', () => {
        const store = createStore()
        for (let id = 1; id <= 3; id += 1) {
            store.insertFile({
                file_id: id,
                storage_key: `photo-${String(id)}.jpg`,
                mime: 'image/jpeg',
                kind: 'image',
                size: 10,
                added_at: 100 + id,
            })
        }
        store.updateFile(2, { deleted_at: 200 })
        expect(
            store.listFilesByIds([2, 3], { activeOnly: true }).map((row) => row.file_id),
        ).toEqual([3])
        expect(store.setFavoriteBatch([1, 2, 3], 1)).toBe(2)
        expect(store.getFile(1)?.favorite).toBe(1)
        expect(store.getFile(2)?.favorite).toBe(0)

        const tagId = store.insertTag({
            name: 'tag',
            name_key: 'tag',
            display_name: 'tag',
            created_at: 1,
            updated_at: 1,
        })
        store.attachTag(1, tagId, 1)
        store.attachTag(2, tagId, 1)
        expect(store.countTagFiles(tagId)).toBe(1)
        store.detachTag(1, tagId)
        expect(store.countTagFiles(tagId)).toBe(0)
    })

    it('文件名的 FTS5 trigram 索引随插入与改名同步', () => {
        const store = createStore()
        store.insertFile({
            file_id: 1,
            storage_key: 'Hello-World-IMG.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
        })
        const search = (term: string): number[] =>
            (
                store
                    .prepare('SELECT rowid FROM files_fts WHERE files_fts MATCH ?')
                    .all(`"${term}"`) as { rowid: number }[]
            ).map((row) => Number(row.rowid))
        expect(search('hello')).toEqual([1])
        store.updateFile(1, { storage_key: 'renamed-bird.jpg' })
        expect(search('hello')).toEqual([])
        expect(search('bird')).toEqual([1])
    })
})
