import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import { closeAllAlbumStores, openAlbumStore } from '../../../../src/main/data/album/album-store.ts'
import { createEngineReader } from '../../../../src/main/kernel-read.ts'
import {
    queryAlbumList,
    type AlbumListQueryParams,
    type AlbumListQueryResult,
} from '../../../../src/main/domain/album-list-query.ts'
import { createQueryPool } from '../../../../src/main/query/query-pool.ts'
import { readQueryRevisionToken } from '../../../../src/main/query/revision.ts'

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
 * 从相册列表结果中读取指定相册摘要。
 *
 * @param page 相册列表页
 * @param albumId 相册 ID
 * @returns 摘要中的资产数
 */
function assetCountOf(page: AlbumListQueryResult, albumId: number): number {
    return page.items.find((item) => item.id === albumId)?.assetCount ?? -1
}

describe('相册列表摘要的跨线程缓存失效', () => {
    it('主线程令牌推进时重算摘要，本线程写入推进代次时立即失效', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-album-list-revision-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const root = join(dir, 'album')
        const albumId = insertAlbumRecord(database, {
            path: root,
            type: 'normal',
            name: '摘要缓存',
        })
        createAlbumPackage(root, { name: '摘要缓存', albumId })
        const store = openAlbumStore(database, albumId)
        store.insertFile({
            file_id: 1,
            storage_key: 'IMG_00000001.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            width: 10,
            height: 10,
        })
        store.insertFile({
            file_id: 2,
            storage_key: 'IMG_00000002.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 200,
            width: 10,
            height: 10,
        })
        const reader = createEngineReader({
            database,
            mediaSecret: 'album-list-revision-test-secret',
            logger: { info: () => undefined, warn: () => undefined },
        })
        const baseParams: AlbumListQueryParams = {
            limit: 10,
            sort: 'updated',
            ascending: false,
            cursor: null,
            search: '',
            revision: 'main:1',
        }
        expect(assetCountOf(queryAlbumList(database, reader, baseParams), albumId)).toBe(2)

        // 绕过 AlbumStore 直接写库（模拟另一连接写入）：本线程代次不变，同一令牌命中缓存。
        store.db
            .prepare(
                `INSERT INTO main.files (file_id, storage_key, mime, kind, size, added_at, sort_at, favorite)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(3, 'IMG_00000003.jpg', 'image/jpeg', 'image', 10, 300, 300, 0)
        store.db
            .prepare('INSERT INTO main.file_exts (file_id, width, height) VALUES (?, ?, ?)')
            .run(3, 10, 10)
        expect(assetCountOf(queryAlbumList(database, reader, baseParams), albumId)).toBe(2)

        // 主线程写入推进代次后携带新令牌：摘要重算并读到最新计数。
        const refreshed = queryAlbumList(database, reader, { ...baseParams, revision: 'main:2' })
        expect(assetCountOf(refreshed, albumId)).toBe(3)

        // 走 AlbumStore 的真实写入推进本线程代次：即使令牌不变也立即失效。
        store.insertFile({
            file_id: 4,
            storage_key: 'IMG_00000004.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 400,
            width: 10,
            height: 10,
        })
        const afterInsert = queryAlbumList(database, reader, { ...baseParams, revision: 'main:2' })
        expect(assetCountOf(afterInsert, albumId)).toBe(4)
    })

    it('查询池派发前为带缓存的只读查询附加当前主线程写代次令牌', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-album-list-pool-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const root = join(dir, 'album')
        const albumId = insertAlbumRecord(database, {
            path: root,
            type: 'normal',
            name: '令牌透传',
        })
        createAlbumPackage(root, { name: '令牌透传', albumId })
        const store = openAlbumStore(database, albumId)
        store.insertFile({
            file_id: 1,
            storage_key: 'IMG_00000001.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 100,
            width: 10,
            height: 10,
        })
        const reader = createEngineReader({
            database,
            mediaSecret: 'album-list-pool-test-secret',
            logger: { info: () => undefined, warn: () => undefined },
        })
        const revisions: Array<string | undefined> = []
        const pool = createQueryPool({
            enabled: false,
            dataDir: dir,
            mediaSecret: 'album-list-pool-test-secret',
            inlineRuntime: {
                dataDir: dir,
                database,
                mediaSecret: 'album-list-pool-test-secret',
                reader: {
                    readAlbumSummary: (targetAlbumId, revision) => {
                        revisions.push(revision)
                        return reader.readAlbumSummary(targetAlbumId, revision)
                    },
                },
            },
            logger: { warn: () => undefined },
        })
        try {
            const params = {
                limit: 10,
                sort: 'created' as const,
                ascending: false,
                cursor: null,
                search: '',
            }
            const first = await pool.run('listAlbums', params)
            expect(assetCountOf(first, albumId)).toBe(1)
            const firstToken = readQueryRevisionToken()
            expect(revisions[0]).toBe(firstToken)
            revisions.length = 0

            // 主线程写入推进代次后，池为下一次查询附加新令牌。
            store.insertFile({
                file_id: 2,
                storage_key: 'IMG_00000002.jpg',
                mime: 'image/jpeg',
                kind: 'image',
                size: 10,
                added_at: 200,
                width: 10,
                height: 10,
            })
            const second = await pool.run('listAlbums', params)
            expect(assetCountOf(second, albumId)).toBe(2)
            const secondToken = readQueryRevisionToken()
            expect(secondToken).not.toBe(firstToken)
            expect(revisions[0]).toBe(secondToken)
        } finally {
            await pool.close()
        }
    })
})
