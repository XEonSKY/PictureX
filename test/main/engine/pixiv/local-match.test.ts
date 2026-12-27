import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import {
    localIllustIds,
    localPageCount,
    localPagesOf,
    localPixivOfAsset,
} from '../../../../src/main/domain/pixiv/local-match.ts'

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

describe('本地文件名匹配 Pixiv 索引', () => {
    it('按文件名解析作品与页号，并在相册变化后刷新索引', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-local-match-'))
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
            storage_key: '123456_p0.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            width: 800,
            height: 600,
        })

        const first = localPagesOf(database, '123456')
        expect(first.size).toBe(1)
        expect(first.get(0)).toMatchObject({ albumId, seq: 1, width: 800, height: 600 })
        expect([...localIllustIds(database)]).toEqual(['123456'])
        expect(localPageCount(database)).toBe(1)
        expect(localPixivOfAsset(database, albumId, 1)).toEqual({
            illustId: '123456',
            pageIndex: 0,
        })

        // 追加同作品第二页：结构代次变化后无需重启索引即可看到新页。
        store.insertFile({
            file_id: 2,
            storage_key: '123456_p1.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 101,
            width: 640,
            height: 480,
        })
        expect(localPagesOf(database, '123456').size).toBe(2)
        expect(localPageCount(database)).toBe(2)

        // 新建另一个相册后，登记代次变化也要触发索引刷新。
        const secondPath = join(dir, 'albums', 'second')
        const secondId = insertAlbumRecord(database, {
            path: secondPath,
            type: 'normal',
            name: 'Second',
        })
        createAlbumPackage(secondPath, { name: 'Second', albumId: secondId })
        openAlbumStore(database, secondId).insertFile({
            file_id: 1,
            storage_key: '987654_p0.png',
            mime: 'image/png',
            kind: 'image',
            size: 10,
            added_at: 102,
        })
        expect([...localIllustIds(database)].sort()).toEqual(['123456', '987654'])
        expect(localPageCount(database)).toBe(3)
    })
})
