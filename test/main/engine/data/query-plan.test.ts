import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) database.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('热门 SQL 查询计划快照', () => {
    it('列表与收藏走覆盖排序索引，FTS 走 trigram 虚表索引且无临时排序', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-query-plan-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const root = join(dir, 'album')
        const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: 'Plan' })
        createAlbumPackage(root, { name: 'Plan', albumId })
        const store = openAlbumStore(database, albumId)
        store.insertFile({
            file_id: 1,
            storage_key: 'IMG_000001.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
        })
        const planOf = (sql: string): string =>
            (store.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail?: string }[])
                .map((row) => String(row.detail ?? ''))
                .join(' | ')

        const listPlan = planOf(
            `SELECT file_id, storage_key, favorite FROM files
             WHERE deleted_at IS NULL ORDER BY sort_at DESC, file_id DESC LIMIT 200`,
        )
        expect(listPlan).toContain('files_sort_idx')
        expect(listPlan).not.toContain('TEMP B-TREE')

        const favoritePlan = planOf(
            `SELECT file_id, storage_key, favorite FROM files
             WHERE deleted_at IS NULL AND favorite = 1 ORDER BY sort_at DESC, file_id DESC LIMIT 200`,
        )
        expect(favoritePlan).toContain('files_fav_sort_idx')
        expect(favoritePlan).not.toContain('TEMP B-TREE')

        const ftsPlan = planOf(
            `SELECT rowid FROM files_fts WHERE files_fts MATCH '"IMG_00"' LIMIT 200`,
        )
        expect(ftsPlan).toContain('VIRTUAL TABLE INDEX')
    })
})
