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
import { writeAlbumMeta } from '../../../../../src/main/data/album/album-meta.ts'
import { createEngineReader } from '../../../../../src/main/kernel-read.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) database.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('相册元数据写入刷新摘要', () => {
    it('封面与 Pixiv 模式写入后读取器立即返回新摘要', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-album-summary-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const root = join(dir, 'album')
        const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: 'Demo' })
        createAlbumPackage(root, { name: 'Demo', albumId })
        const store = openAlbumStore(database, albumId)
        store.insertFile({
            file_id: 1,
            storage_key: 'photo.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
        })
        const reader = createEngineReader({
            database,
            mediaSecret: '0123456789abcdef0123456789abcdef',
            logger: { info: () => undefined, warn: () => undefined },
        })
        const initial = reader.readAlbumSummary(albumId)
        expect(initial.coverSeq).toBe(1)
        expect(initial.pixivMode).toBe(false)

        store.insertFile({
            file_id: 2,
            storage_key: 'second.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 200,
        })
        expect(reader.readAlbumSummary(albumId).coverSeq).toBe(2)
        writeAlbumMeta(database, albumId, { coverFileId: 1 })
        expect(reader.readAlbumSummary(albumId).coverSeq).toBe(1)
        writeAlbumMeta(database, albumId, { pixivMode: true })
        expect(reader.readAlbumSummary(albumId).pixivMode).toBe(true)
    })
})
