import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store'
import { linkFolder } from '../../../../src/main/data/album/linked'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database'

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

describe('关联相册扫描', () => {
    it('无法探测尺寸时退回 1×1 占位', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-link-'))
        dirs.push(dir)
        const root = join(dir, 'media')
        mkdirSync(root)
        writeFileSync(join(root, 'a.jpg'), 'not-an-image')
        writeFileSync(join(root, 'b.png'), 'not-an-image')
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumId = insertAlbumRecord(database, { path: root, type: 'link', name: 'Linked' })

        const result = await linkFolder({ database, albumId, root })

        expect(result).toEqual({ added: 2, skipped: 0, modified: 0 })
        const files = openAlbumStore(database, albumId).listFiles()
        expect(files.map((file) => file.storage_key).sort()).toEqual(['a.jpg', 'b.png'])
        for (const file of files) {
            expect(file.width).toBe(1)
            expect(file.height).toBe(1)
        }
    })

    it('新增文件入库前探测真实宽高，避免瀑布流使用 1×1 方块占位', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-link-'))
        dirs.push(dir)
        const root = join(dir, 'media')
        mkdirSync(root)
        // 6×4 PNG：与正方形占位明显不同，锁定新增文件在 linkFolder 内完成尺寸探测。
        const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4jwEYyBUCAKYyR7nEjFq4AAAAAElFTkSuQmCC',
            'base64',
        )
        writeFileSync(join(root, 'wide.png'), png)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const albumId = insertAlbumRecord(database, { path: root, type: 'link', name: 'Linked' })

        const result = await linkFolder({ database, albumId, root })

        expect(result).toEqual({ added: 1, skipped: 0, modified: 0 })
        const files = openAlbumStore(database, albumId).listFiles()
        expect(files).toHaveLength(1)
        expect(files[0]?.width).toBe(6)
        expect(files[0]?.height).toBe(4)
    })
})
