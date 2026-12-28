import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    openAlbumStore,
    type AlbumStore,
} from '../../../../src/main/data/album/album-store.ts'
import {
    attachTag,
    createOrGetTag,
    deleteTag,
    detachTag,
} from '../../../../src/main/data/tags/index.ts'
import { getAssetTags, searchTags } from '../../../../src/main/data/tags/asset-tags.ts'
import { queryTags } from '../../../../src/main/data/tags/query.ts'
import {
    getGlobalTag,
    listGlobalTags,
    listTags,
    parseTagId,
    type TagRow,
} from '../../../../src/main/data/tags/tags.ts'
import { createEngineReader } from '../../../../src/main/kernel-read.ts'
import { executeQueryTask } from '../../../../src/main/query/runtime.ts'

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

/** 测试相册上下文：应用库、相册库与数据目录。 */
interface AlbumFixture {
    readonly dir: string
    readonly database: AppDatabase
    readonly albumId: number
    readonly store: AlbumStore
}

/**
 * 创建带资产的普通相册夹具。
 *
 * @param fileIds 预置资产序号
 * @returns 相册夹具
 */
function createAlbumFixture(fileIds: readonly number[]): AlbumFixture {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-tag-counts-'))
    dirs.push(dir)
    const database = openAppDatabase(join(dir, 'app.db'))
    databases.push(database)
    const root = join(dir, 'album')
    const albumId = insertAlbumRecord(database, { path: root, type: 'normal', name: '标签缓存' })
    createAlbumPackage(root, { name: '标签缓存', albumId })
    const store = openAlbumStore(database, albumId)
    for (const fileId of fileIds) {
        store.insertFile({
            file_id: fileId,
            storage_key: `IMG_${String(fileId).padStart(8, '0')}.jpg`,
            mime: 'image/jpeg',
            kind: 'image',
            size: fileId * 10,
            added_at: 100 + fileId,
            width: 10,
            height: 10,
        })
    }
    return { dir, database, albumId, store }
}

/**
 * 读取指定标签的活动计数；不存在时返回 -1。
 *
 * @param rows 标签行
 * @param id 标签组合标识
 * @returns 活动计数
 */
function countOf(rows: readonly TagRow[], id: string): number {
    return rows.find((row) => row.id === id)?.assetCount ?? -1
}

describe('相册标签活动计数缓存', () => {
    it('文件增删、标签绑定与删除都会使计数立即失效', () => {
        const { database, albumId, store } = createAlbumFixture([1, 2, 3, 4])
        const landscape = createOrGetTag(database, { albumId, name: '风景', now: 1000 })
        const portrait = createOrGetTag(database, { albumId, name: '人像', now: 1000 })
        attachTag(database, albumId, 1, landscape.id)
        attachTag(database, albumId, 2, landscape.id)
        attachTag(database, albumId, 1, portrait.id)

        expect(countOf(listTags(database, albumId), landscape.id)).toBe(2)
        expect(countOf(listTags(database, albumId), portrait.id)).toBe(1)
        // 重复读取沿用缓存结果。
        expect(countOf(listTags(database, albumId), landscape.id)).toBe(2)

        // 标签绑定推进标签代次：缓存立即失效。
        attachTag(database, albumId, 3, landscape.id)
        expect(countOf(listTags(database, albumId), landscape.id)).toBe(3)
        detachTag(database, albumId, 1, portrait.id)
        expect(countOf(listTags(database, albumId), portrait.id)).toBe(0)

        // 单标签查询与相册列表共用同一份计数缓存。
        expect(getGlobalTag(database, landscape.id)?.assetCount).toBe(3)
        expect(getGlobalTag(database, '999:1')).toBeNull()

        // 文件删除推进相册库代次：被删资产不再计入活动数。
        store.deleteFile(2)
        expect(countOf(listTags(database, albumId), landscape.id)).toBe(2)

        // 新增文件并绑定标签。
        store.insertFile({
            file_id: 5,
            storage_key: 'IMG_00000005.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 50,
            added_at: 105,
            width: 10,
            height: 10,
        })
        attachTag(database, albumId, 5, landscape.id)
        expect(countOf(listTags(database, albumId), landscape.id)).toBe(3)
        expect(countOf(listGlobalTags(database), landscape.id)).toBe(3)

        // 资产标签查询与搜索结果同样读取缓存计数。
        expect(
            getAssetTags(database, albumId, 3).find((row) => row.id === landscape.id),
        ).toMatchObject({ assetCount: 3 })
        expect(searchTags(database, albumId, '风')[0]).toMatchObject({ assetCount: 3 })
        expect(searchTags(database, undefined, '风')[0]).toMatchObject({ assetCount: 3 })

        // 删除标签推进标签代次。
        deleteTag(database, portrait.id)
        expect(listTags(database, albumId).some((row) => row.id === portrait.id)).toBe(false)
        expect(listGlobalTags(database).some((row) => row.id === portrait.id)).toBe(false)
    })

    it('主线程写代次令牌变化使跨线程缓存失效', async () => {
        const { dir, database, albumId, store } = createAlbumFixture([1, 2, 3])
        const landscape = createOrGetTag(database, { albumId, name: '风景', now: 1000 })
        const localTagId = parseTagId(landscape.id)?.tagId
        if (localTagId === undefined) {
            throw new Error('标签标识非法')
        }
        attachTag(database, albumId, 1, landscape.id)

        // 模拟主线程令牌：第一次读取建立缓存。
        expect(countOf(listTags(database, albumId, { revision: 'main:1' }), landscape.id)).toBe(1)

        // 绕过 AlbumStore 直接写库（模拟另一连接写入）：本线程代次不变，令牌不变时仍是缓存值。
        store.db
            .prepare('INSERT INTO main.file_tags (file_id, tag_id, created_at) VALUES (?, ?, ?)')
            .run(2, localTagId, 1)
        expect(countOf(listTags(database, albumId, { revision: 'main:1' }), landscape.id)).toBe(1)

        // 主线程写入推进代次后携带新令牌：各入口都重算并读到最新计数。
        expect(countOf(listTags(database, albumId, { revision: 'main:2' }), landscape.id)).toBe(2)
        expect(getGlobalTag(database, landscape.id, { revision: 'main:2' })?.assetCount).toBe(2)
        expect(countOf(listGlobalTags(database, { revision: 'main:2' }), landscape.id)).toBe(2)
        expect(countOf(listGlobalTags(database, { revision: 'main:2' }), landscape.id)).toBe(2)

        const page = await queryTags(database, { albumId }, { revision: 'main:2' })
        expect(page.items.find((row) => row.id === landscape.id)?.assetCount).toBe(2)

        // 查询执行器把载荷里的令牌传给标签分页。
        const reader = createEngineReader({
            database,
            mediaSecret: 'tag-counts-test-secret',
            logger: { info: () => undefined, warn: () => undefined },
        })
        const runtime = {
            dataDir: dir,
            database,
            mediaSecret: 'tag-counts-test-secret',
            reader,
        }
        const viaRuntime = (await executeQueryTask(runtime, {
            kind: 'queryTags',
            payload: { query: { albumId }, revision: 'main:2' },
        })) as { items: TagRow[] }
        expect(viaRuntime.items.find((row) => row.id === landscape.id)?.assetCount).toBe(2)

        // 同一令牌内再次直接写库仍命中缓存；令牌推进后失效。
        store.db
            .prepare('INSERT INTO main.file_tags (file_id, tag_id, created_at) VALUES (?, ?, ?)')
            .run(3, localTagId, 1)
        expect(countOf(listTags(database, albumId, { revision: 'main:2' }), landscape.id)).toBe(2)
        const viaRuntimeAfterWrite = (await executeQueryTask(runtime, {
            kind: 'queryTags',
            payload: { query: { albumId }, revision: 'main:3' },
        })) as { items: TagRow[] }
        expect(viaRuntimeAfterWrite.items.find((row) => row.id === landscape.id)?.assetCount).toBe(
            3,
        )
    })
})
