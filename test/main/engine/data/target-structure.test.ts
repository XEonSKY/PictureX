import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { openSqliteDatabase } from '../../../../src/main/data/database/sqlite.ts'
import {
    thumbsCacheSchemaSql,
    videoCacheSchemaSql,
    pixivCacheSchemaSql,
} from '../../../../src/main/data/database/cache-schema.ts'
import {
    linkAlbumSchemaSql,
    normalAlbumSchemaSql,
} from '../../../../src/main/data/database/album-schema.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord, listAlbumRecords } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import { pixivDatabaseSchemaSql } from '../../../../src/main/data/database/pixiv-schema.ts'
import { attachTag, createOrGetTag } from '../../../../src/main/data/tags/index.ts'
import { listTags } from '../../../../src/main/data/tags/tags.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-target-'))
    dirs.push(dir)
    return dir
}

function tablesOf(path: string, sql: string): string[] {
    const db = new DatabaseSync(path)
    try {
        db.exec(sql)
        return (
            db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
                name: string
            }[]
        )
            .map((row) => row.name)
            .filter((name) => !name.startsWith('sqlite_'))
    } finally {
        db.close()
    }
}

afterEach(() => {
    closeAllAlbumStores()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('0.4.0 目标数据结构', () => {
    it('app.db 只保留最小表清单并使用回滚日志', () => {
        const dir = tempDir()
        const path = join(dir, 'app.db')
        const database = openAppDatabase(path)
        databases.push(database)
        const names = (
            database
                .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .all() as { name: string }[]
        )
            .map((row) => row.name)
            .filter((name) => !name.startsWith('sqlite_'))
        expect(names).toEqual([
            'album_locks',
            'albums',
            'import_items',
            'import_tasks',
            'kv',
            'system_messages',
            'tasks',
        ])
        const mode = database.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        expect(mode.journal_mode).toBe('delete')
        expect(existsSync(`${path}-wal`)).toBe(false)
        expect(existsSync(`${path}-shm`)).toBe(false)
        const albumColumns = (
            database.prepare('PRAGMA table_info(albums)').all() as { name: string }[]
        ).map((c) => c.name)
        expect(albumColumns).toEqual([
            'album_id',
            'path',
            'type',
            'name',
            'created_at',
            'updated_at',
        ])
    })

    it('普通相册库与 link.db 使用目标表结构', () => {
        const dir = tempDir()
        const normal = tablesOf(join(dir, 'normal.db'), normalAlbumSchemaSql)
        expect(normal).toContain('files_fts')
        expect(normal.filter((name) => !name.startsWith('files_fts'))).toEqual([
            'file_exts',
            'file_tags',
            'files',
            'tags',
        ])
        const link = tablesOf(join(dir, 'link.db'), linkAlbumSchemaSql)
        expect(link).toContain('album_meta')
        expect(link).toContain('files')
        // 0.4.0 起相册库不再保存任何相册级 Pixiv 关联表。
        for (const removed of [
            'pixiv_download_pages',
            'pixiv_fill_retries',
            'pixiv_ignored_assets',
            'pixiv_links',
            'pixiv_marks',
            'pixiv_sync_checkpoints',
        ]) {
            expect(normal).not.toContain(removed)
            expect(link).not.toContain(removed)
        }
        const db = new DatabaseSync(join(dir, 'normal.db'))
        try {
            const fileColumns = (
                db.prepare('PRAGMA table_info(files)').all() as { name: string }[]
            ).map((c) => c.name)
            expect(fileColumns).toEqual([
                'file_id',
                'storage_key',
                'mime',
                'kind',
                'size',
                'added_at',
                'sort_at',
                'favorite',
                'deleted_at',
            ])
            const tagColumns = (
                db.prepare('PRAGMA table_info(tags)').all() as { name: string }[]
            ).map((c) => c.name)
            expect(tagColumns).not.toContain('asset_count')
            expect(tagColumns).not.toContain('origin')
        } finally {
            db.close()
        }
    })

    it('派生缓存库表结构与目标一致', () => {
        const dir = tempDir()
        const thumbs = tablesOf(join(dir, 'thumbs.cache.db'), thumbsCacheSchemaSql)
        expect(thumbs).toEqual(['meta', 'thumbs'])
        const video = tablesOf(join(dir, 'video.cache.db'), videoCacheSchemaSql)
        expect(video).toEqual(['frame', 'meta', 'packs', 'sprite', 'transcode'])
        const pixiv = tablesOf(join(dir, 'pixiv.cache.db'), pixivCacheSchemaSql)
        expect(pixiv).toEqual([
            'avatar',
            'cache_kv',
            'cover',
            'large',
            'medium',
            'meta',
            'original',
            'packs',
            'ugoira',
        ])
    })

    it('pixiv.db 包含全局资料表与待同步队列表', () => {
        const dir = tempDir()
        expect(tablesOf(join(dir, 'pixiv.db'), pixivDatabaseSchemaSql)).toEqual([
            'pixiv_authors',
            'pixiv_illust_pages',
            'pixiv_illust_tags',
            'pixiv_illusts',
            'pixiv_sync_queue',
            'pixiv_tags',
        ])
    })

    it('普通与关联相册共用 AlbumStore 语义且标签计数实时聚合', () => {
        const dir = tempDir()
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const normalPath = join(dir, 'albums', 'demo')
        const normalId = insertAlbumRecord(database, {
            path: normalPath,
            type: 'normal',
            name: 'Demo',
        })
        createAlbumPackage(normalPath, { name: 'Demo', albumId: normalId })
        const linkPath = join(dir, 'linked')
        const linkId = insertAlbumRecord(database, { path: linkPath, type: 'link', name: 'Linked' })
        expect(listAlbumRecords(database).map((album) => album.album_id)).toEqual([
            normalId,
            linkId,
        ])
        for (const albumId of [normalId, linkId]) {
            const store = openAlbumStore(database, albumId)
            store.insertFile({
                file_id: 1,
                storage_key: 'a.jpg',
                mime: 'image/jpeg',
                kind: 'image',
                size: 10,
                added_at: 100,
                width: 20,
                height: 10,
            })
            expect(store.listFiles()).toHaveLength(1)
            expect(store.listFiles()[0]?.filename).toBe('a.jpg')
            const tag = createOrGetTag(database, { albumId, name: '风景', now: 1000 })
            attachTag(database, albumId, 1, tag.id)
            expect(listTags(database, albumId)[0]?.assetCount).toBe(1)
            expect(store.findTagByNameKey('风景')?.tag_id).toBeGreaterThan(0)
        }
        const secondLinkId = insertAlbumRecord(database, {
            path: join(dir, 'linked-second'),
            type: 'link',
            name: 'Linked Second',
        })
        const secondLinkStore = openAlbumStore(database, secondLinkId)
        secondLinkStore.insertFile({
            file_id: 7,
            storage_key: 'b.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 20,
            added_at: 200,
        })
        expect(secondLinkStore.listFiles().map((file) => file.storage_key)).toEqual(['b.jpg'])
        expect(
            openAlbumStore(database, linkId)
                .listFiles()
                .map((file) => file.storage_key),
        ).toEqual(['a.jpg'])
        const sqlite = openSqliteDatabase(join(dir, 'link.db'))
        try {
            const row = sqlite.prepare('SELECT COUNT(*) AS n FROM album_meta').get() as {
                n: number
            }
            expect(row.n).toBeGreaterThanOrEqual(0)
        } finally {
            sqlite.close()
        }
    })
})
