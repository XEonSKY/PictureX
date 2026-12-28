import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import { closeAllThumbsDatabases } from '../../../../src/main/data/database/thumbs.ts'
import { putThumb } from '../../../../src/main/data/media/thumbs/cache.ts'
import { compactThumbPacks } from '../../../../src/main/data/media/thumbs/gc.ts'
import {
    clearIgnoredLinkedKeys,
    linkFolder,
    readIgnoredLinkedKeys,
} from '../../../../src/main/data/album/linked.ts'
import {
    deleteAssets,
    purgeAlbumTrash,
    restoreAssets,
} from '../../../../src/main/data/media/trash.ts'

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

it('删除、恢复、彻底清理保持媒体文件与索引一致', async () => {
    const work = mkdtempSync(join(tmpdir(), 'picturex-trash-flow-'))
    dirs.push(work)
    const database = openAppDatabase(join(work, 'data', 'app.db'))
    databases.push(database)
    const root = join(work, 'album')
    const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '测试' })
    createAlbumPackage(root, { name: '测试', albumId })
    const source = join(root, 'photo.png')
    writeFileSync(source, Buffer.from('photo-data'))
    const store = openAlbumStore(database, albumId)
    store.insertFile({
        file_id: 1,
        storage_key: 'photo.png',
        mime: 'image/png',
        kind: 'image',
        size: 10,
        added_at: 1,
    })

    const deleted = await deleteAssets({ database, albumId, seqs: [1] })
    expect(deleted).toMatchObject({ deleted: 1, moved: 1 })
    expect(store.getFile(1, false)).toBeUndefined()
    expect(existsSync(source)).toBe(false)

    const restored = await restoreAssets({ database, albumId, seqs: [1] })
    expect(restored).toMatchObject({ restored: 1, moved: 1, failed: [] })
    expect(store.getFile(1, false)?.storage_key).toBe('photo.png')
    expect(existsSync(source)).toBe(true)

    await deleteAssets({ database, albumId, seqs: [1] })
    const cacheRoot = join(work, 'data', 'cache')
    await putThumb({
        cacheRoot,
        albumId,
        assetSeq: 1,
        size: 256,
        data: Buffer.from('thumb-bytes'),
        fingerprint: 'f',
    })
    const purged = await purgeAlbumTrash({ database, albumId, dataDir: join(work, 'data') })
    expect(purged.removed).toBe(1)
    expect(purged.reclaimedBytes).toBe(0)
    expect(store.getFile(1, true)).toBeUndefined()
    expect(existsSync(source)).toBe(false)
    const thumbRows = (
        (await import('../../../../src/main/data/database/thumbs.ts'))
            .openThumbsCacheDatabase(cacheRoot)
            .prepare('SELECT COUNT(*) AS count FROM thumbs WHERE album_id = ? AND asset_seq = 1')
            .get(albumId) as { count: number }
    ).count
    expect(thumbRows).toBe(0)
    const compacted = await compactThumbPacks(join(work, 'data'))
    expect(compacted.bytes).toBeGreaterThan(0)
    expect(compacted.removed).toBe(1)
})

it('关联相册删除后写入忽略表，自动扫描不会立即复活，显式重扫可恢复', async () => {
    const work = mkdtempSync(join(tmpdir(), 'picturex-link-ignore-'))
    dirs.push(work)
    const database = openAppDatabase(join(work, 'data', 'app.db'))
    databases.push(database)
    const root = join(work, 'linked')
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'a.png'), Buffer.from('a'))
    const albumId = insertAlbumRecord(database, { path: root, type: 'link', name: '关联' })
    expect((await linkFolder({ database, albumId, root })).added).toBe(1)
    const row = openAlbumStore(database, albumId).listFiles()[0]
    expect(row).toBeDefined()

    await deleteAssets({ database, albumId, seqs: [row!.file_id] })
    expect(openAlbumStore(database, albumId).listFiles()).toHaveLength(0)
    expect(
        (
            await linkFolder({
                database,
                albumId,
                root,
                ignoredStorageKeys: readIgnoredLinkedKeys(database, albumId),
            })
        ).added,
    ).toBe(0)

    clearIgnoredLinkedKeys(database, albumId)
    expect(
        (
            await linkFolder({
                database,
                albumId,
                root,
                ignoredStorageKeys: readIgnoredLinkedKeys(database, albumId),
            })
        ).added,
    ).toBe(1)
})
