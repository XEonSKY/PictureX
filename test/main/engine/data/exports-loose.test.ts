import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import { insertAlbumRecord, looseAlbumPath } from '../../../../src/main/data/album/registry.ts'
import { exportAssets } from '../../../../src/main/domain/exports/index.ts'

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

it('全局相册导出解析绝对 storage_key，不把空媒体根变成 cwd', async () => {
    const work = mkdtempSync(join(tmpdir(), 'picturex-export-loose-'))
    dirs.push(work)
    const database = openAppDatabase(join(work, 'data', 'app.db'))
    databases.push(database)
    const sourceDir = join(work, 'outside')
    mkdirSync(sourceDir, { recursive: true })
    const source = join(sourceDir, 'loose.png')
    writeFileSync(source, Buffer.from('loose-media'))
    const albumId = insertAlbumRecord(database, {
        path: looseAlbumPath,
        type: 'link',
        name: '全局相册',
    })
    openAlbumStore(database, albumId).insertFile({
        file_id: 1,
        storage_key: source,
        mime: 'image/png',
        kind: 'image',
        size: 11,
        added_at: 1,
    })
    const targetDir = join(work, 'out')

    const result = await exportAssets({ database, albumId, targetDir })

    expect(result).toEqual({ exported: 1, failed: 0, total: 1 })
    expect(readdirSync(targetDir)).toContain('loose.png')
})
