import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../../src/main/data/album/registry.ts'
import {
    albumReadConnectionStats,
    closeAlbumStoreByPath,
    closeAllAlbumStores,
    closeIdleAlbumReadViews,
    openAlbumReadView,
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

/**
 * 建应用库与一个带资产的普通相册。
 *
 * @param name 相册目录名
 * @returns 应用库与相册 ID
 */
function setupAlbum(name: string): { database: AppDatabase; albumId: number; albumPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-album-readview-'))
    dirs.push(dir)
    const database = openAppDatabase(join(dir, 'app.db'))
    databases.push(database)
    const albumPath = join(dir, 'albums', name)
    const albumId = insertAlbumRecord(database, { path: albumPath, type: 'normal', name })
    createAlbumPackage(albumPath, { name, albumId })
    const store = openAlbumStore(database, albumId)
    store.insertFile({
        file_id: 1,
        storage_key: 'a.jpg',
        mime: 'image/jpeg',
        kind: 'image',
        size: 10,
        added_at: 100,
    })
    return { database, albumId, albumPath }
}

describe('相册只读扫描连接生命周期', () => {
    it('只读视图可读数据，空闲超阈值后关闭并可重新打开', () => {
        const { database, albumId } = setupAlbum('idle')
        const view = openAlbumReadView(database, albumId)
        expect(view).not.toBeNull()
        const row = view?.prepare('SELECT COUNT(*) AS n FROM files').get() as
            { n: number } | undefined
        expect(row?.n).toBe(1)
        expect(albumReadConnectionStats().open).toBe(1)

        // 未超阈值不关闭；超阈值后空闲关闭，下一次打开重新建连接。
        expect(closeIdleAlbumReadViews(Date.now(), 60_000)).toBe(0)
        expect(closeIdleAlbumReadViews(Date.now() + 60_001)).toBe(1)
        expect(albumReadConnectionStats().open).toBe(0)

        const reopened = openAlbumReadView(database, albumId)
        const again = reopened?.prepare('SELECT COUNT(*) AS n FROM files').get() as
            { n: number } | undefined
        expect(again?.n).toBe(1)
        expect(albumReadConnectionStats().open).toBe(1)
    })

    it('按路径关闭相册库时同时关闭只读扫描连接', () => {
        const { database, albumId, albumPath } = setupAlbum('by-path')
        expect(openAlbumReadView(database, albumId)).not.toBeNull()
        expect(albumReadConnectionStats().open).toBe(1)

        closeAlbumStoreByPath(join(albumPath, '.px', 'index.db'))
        expect(albumReadConnectionStats().open).toBe(0)
    })

    it('打开数量超过上限时按最久未使用淘汰', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-album-readview-cap-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumIds: number[] = []
        for (let index = 0; index < 20; index += 1) {
            const albumPath = join(dir, 'albums', `cap-${String(index)}`)
            const albumId = insertAlbumRecord(database, {
                path: albumPath,
                type: 'normal',
                name: `cap-${String(index)}`,
            })
            createAlbumPackage(albumPath, { name: `cap-${String(index)}`, albumId })
            openAlbumStore(database, albumId).insertFile({
                file_id: 1,
                storage_key: 'a.jpg',
                mime: 'image/jpeg',
                kind: 'image',
                size: 10,
                added_at: 100,
            })
            albumIds.push(albumId)
        }
        for (const albumId of albumIds) {
            expect(openAlbumReadView(database, albumId)).not.toBeNull()
        }
        const stats = albumReadConnectionStats()
        expect(stats.open).toBeLessThanOrEqual(stats.maxOpen)
        expect(stats.maxOpen).toBe(16)
    })
})
