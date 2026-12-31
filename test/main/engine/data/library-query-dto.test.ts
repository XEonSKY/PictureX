import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { createAlbumPackage } from '../../../../src/main/data/album/manifest.ts'
import { insertAlbumRecord } from '../../../../src/main/data/album/registry.ts'
import {
    closeAllAlbumStores,
    openAlbumStore,
    type AlbumStore,
} from '../../../../src/main/data/album/album-store.ts'
import { attachTag, createOrGetTag, parseTagId } from '../../../../src/main/data/tags/index.ts'
import { toAssetSummary } from '../../../../src/main/asset-rows.ts'
import {
    listAssetRowFromSql,
    queryAlbumAssets,
    queryLibraryAssets,
    type AlbumAssetsQueryParams,
    type AssetListRow,
    type LibraryQueryParams,
} from '../../../../src/main/domain/library-query.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []

afterEach(() => {
    vi.restoreAllMocks()
    closeAllAlbumStores()
    for (const database of databases.splice(0)) {
        database.close()
    }
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/** 双相册图库夹具。 */
interface LibraryFixture {
    readonly dir: string
    readonly database: AppDatabase
    readonly albumA: number
    readonly albumB: number
    readonly storeA: AlbumStore
    readonly storeB: AlbumStore
}

/**
 * 创建含两个普通相册与 5 个资产的图库夹具。
 *
 * 资产的全局排序值（taken_at ?? added_at）依次为：B2=500、A3=400、A1=300、A2=250、B1=150。
 *
 * @returns 图库夹具
 */
function createLibraryFixture(): LibraryFixture {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-library-dto-'))
    dirs.push(dir)
    const database = openAppDatabase(join(dir, 'app.db'))
    databases.push(database)
    const rootA = join(dir, 'album-a')
    const rootB = join(dir, 'album-b')
    const albumA = insertAlbumRecord(database, { path: rootA, type: 'normal', name: 'A' })
    const albumB = insertAlbumRecord(database, { path: rootB, type: 'normal', name: 'B' })
    createAlbumPackage(rootA, { name: 'A', albumId: albumA })
    createAlbumPackage(rootB, { name: 'B', albumId: albumB })
    const storeA = openAlbumStore(database, albumA)
    const storeB = openAlbumStore(database, albumB)
    storeA.insertFile({
        file_id: 1,
        storage_key: 'sub/IMG_00000001.jpg',
        mime: 'image/jpeg',
        kind: 'image',
        size: 101,
        added_at: 100,
        width: 1200,
        height: 800,
        taken_at: 300,
        sha256: 'a'.repeat(64),
        phash: 'phash-a1',
        duration_ms: null,
        meta_json: '{"detailOnly":"meta-a1"}',
    })
    storeA.insertFile({
        file_id: 2,
        storage_key: 'IMG_00000002.jpg',
        mime: 'image/png',
        kind: 'image',
        size: 102,
        added_at: 250,
        width: 640,
        height: 480,
        taken_at: null,
        meta_json: '{"detailOnly":"meta-a2"}',
    })
    storeA.insertFile({
        file_id: 3,
        storage_key: 'PIXIV_123_p0.jpg',
        mime: 'image/jpeg',
        kind: 'image',
        size: 103,
        added_at: 400,
        width: 0,
        height: 0,
        taken_at: 400,
    })
    storeB.insertFile({
        file_id: 1,
        storage_key: 'IMG_00000001.jpg',
        mime: 'image/jpeg',
        kind: 'image',
        size: 201,
        added_at: 150,
        width: 800,
        height: 600,
        taken_at: null,
    })
    storeB.insertFile({
        file_id: 2,
        storage_key: 'clip.mp4',
        mime: 'video/mp4',
        kind: 'video',
        size: 2048,
        added_at: 500,
        width: 1920,
        height: 1080,
        duration_ms: 5000,
        taken_at: 500,
        meta_json: '{"detailOnly":"meta-b2"}',
    })
    return { dir, database, albumA, albumB, storeA, storeB }
}

/** 基础查询参数（无筛选、无游标）。 */
const baseParams: LibraryQueryParams = {
    limit: 10,
    cursor: null,
    tagRefs: [],
    keyword: '',
    favoriteOnly: false,
    pixivOnly: false,
}

/**
 * 把图库行格式化为 `album:file` 标识，便于断言顺序。
 *
 * @param rows 图库行
 * @returns 标识列表
 */
function idsOf(rows: readonly AssetListRow[]): string[] {
    return rows.map((row) => `${String(row.album_id)}:${String(row.file_id)}`)
}

describe('资产列表精简 DTO（全库图库与单册共用）', () => {
    it('查询层直接构造精简行，不携带详情字段且可直接生成摘要', () => {
        const { database, albumA, albumB } = createLibraryFixture()
        const result = queryLibraryAssets(database, baseParams)
        expect(result.total).toBe(5)
        expect(result.nextCursor).toBeNull()
        expect(idsOf(result.rows)).toEqual([
            `${String(albumB)}:2`,
            `${String(albumA)}:3`,
            `${String(albumA)}:1`,
            `${String(albumA)}:2`,
            `${String(albumB)}:1`,
        ])
        const expectedKeys = [
            'added_at',
            'album_id',
            'deleted_at',
            'favorite',
            'file_id',
            'filename',
            'height',
            'kind',
            'size',
            'storage_key',
            'taken_at',
            'width',
        ]
        for (const row of result.rows) {
            expect(Object.keys(row).sort()).toEqual(expectedKeys)
            expect(row.deleted_at).toBeNull()
            expect(row).not.toHaveProperty('meta_json')
            expect(row).not.toHaveProperty('sha256')
            expect(row).not.toHaveProperty('phash')
            expect(row).not.toHaveProperty('mime')
            expect(row).not.toHaveProperty('duration_ms')
        }
        const first = result.rows.find(
            (row) => row.album_id === albumA && row.file_id === 1,
        ) as AssetListRow
        expect(first).toEqual({
            album_id: albumA,
            file_id: 1,
            storage_key: 'sub/IMG_00000001.jpg',
            filename: 'IMG_00000001.jpg',
            kind: 'image',
            width: 1200,
            height: 800,
            taken_at: 300,
            size: 101,
            added_at: 100,
            favorite: 0,
            deleted_at: null,
        })
        const video = result.rows.find(
            (row) => row.album_id === albumB && row.file_id === 2,
        ) as AssetListRow
        expect(video.kind).toBe('video')
        expect(video.width).toBe(1920)
        expect(video.height).toBe(1080)
        expect(() => structuredClone(result)).not.toThrow()

        // 精简行与完整资产行都能直接产出摘要。
        const summary = toAssetSummary('library-dto-test-secret', first)
        expect(summary).toMatchObject({
            id: `${String(albumA)}:1`,
            albumId: albumA,
            seq: 1,
            filename: 'IMG_00000001.jpg',
            kind: 'image',
            width: 1200,
            height: 800,
            takenAt: 300_000,
            size: 101,
            addedAt: 100_000,
            deletedAt: null,
            favorite: false,
        })
        expect(typeof summary.thumbUrl).toBe('string')
        expect(summary.thumbUrl.length).toBeGreaterThan(0)
        // 本地摘要与 Pixiv 同口径：中图与大图档位随列表下发，供网格和查看器选档。
        expect(summary.thumbUrls[540]).toBe(summary.thumbUrl)
        expect(typeof summary.thumbUrls[1200]).toBe('string')
        expect(Object.keys(summary.thumbUrls).sort()).toEqual(['1200', '540'])
    })

    it('标签、收藏、关键词与 Pixiv 筛选以及游标分页语义不变', () => {
        const { database, albumA, albumB, storeA } = createLibraryFixture()
        const tag = createOrGetTag(database, { albumId: albumA, name: '旅行', now: 1000 })
        attachTag(database, albumA, 1, tag.id)
        attachTag(database, albumA, 2, tag.id)

        const byTag = queryLibraryAssets(database, { ...baseParams, tagRefs: [tag.id] })
        expect(byTag.total).toBe(2)
        expect(idsOf(byTag.rows)).toEqual([`${String(albumA)}:1`, `${String(albumA)}:2`])

        storeA.updateFile(3, { favorite: 1 })
        const byFavorite = queryLibraryAssets(database, { ...baseParams, favoriteOnly: true })
        expect(byFavorite.total).toBe(1)
        expect(idsOf(byFavorite.rows)).toEqual([`${String(albumA)}:3`])

        const byFts = queryLibraryAssets(database, { ...baseParams, keyword: '00000002' })
        expect(byFts.total).toBe(1)
        expect(idsOf(byFts.rows)).toEqual([`${String(albumA)}:2`])

        // 2 字符关键词走 LIKE 降级路径。
        const byShortKeyword = queryLibraryAssets(database, { ...baseParams, keyword: 'mg' })
        expect(byShortKeyword.total).toBe(3)
        expect(idsOf(byShortKeyword.rows)).toEqual([
            `${String(albumA)}:1`,
            `${String(albumA)}:2`,
            `${String(albumB)}:1`,
        ])

        const byPixiv = queryLibraryAssets(database, { ...baseParams, pixivOnly: true })
        expect(byPixiv.total).toBe(1)
        expect(idsOf(byPixiv.rows)).toEqual([`${String(albumA)}:3`])

        // 游标翻页不重不漏、顺序与整页一致。
        const full = idsOf(queryLibraryAssets(database, baseParams).rows)
        const paged: string[] = []
        let cursor: LibraryQueryParams['cursor'] = null
        for (let guard = 0; guard < 10; guard += 1) {
            const page = queryLibraryAssets(database, { ...baseParams, limit: 2, cursor })
            paged.push(...idsOf(page.rows))
            expect(page.total).toBe(5)
            if (page.nextCursor === null) {
                break
            }
            const [version, value, albumId, seq] = page.nextCursor.split(':')
            expect(version).toBeTruthy()
            cursor = {
                value: Number(value),
                albumId: Number(albumId),
                seq: Number(seq),
            }
        }
        expect(paged).toEqual(full)
    })

    it('单册回收站列表复用的映射保留删除时间并忽略详情列', () => {
        expect(
            listAssetRowFromSql({
                album_id: 3,
                file_id: 9,
                storage_key: 'dir/clip.mp4',
                filename: 'ignored-by-mapper.mp4',
                kind: 'video',
                size: 42,
                added_at: 200,
                favorite: 1,
                deleted_at: 150,
                width: 0,
                height: 0,
                taken_at: null,
                mime: 'video/mp4',
                sha256: 'hash',
                phash: 'phash',
                duration_ms: 5000,
                meta_json: '{"detail":true}',
            }),
        ).toEqual({
            album_id: 3,
            file_id: 9,
            storage_key: 'dir/clip.mp4',
            filename: 'clip.mp4',
            kind: 'video',
            width: 0,
            height: 0,
            taken_at: null,
            size: 42,
            added_at: 200,
            favorite: 1,
            deleted_at: 150,
        })
    })

    it('单册筛选总数按写入代次与主线程令牌缓存，翻页不重复 COUNT', () => {
        const { database, storeA } = createLibraryFixture()
        const countSqls: string[] = []
        const originalPrepare = storeA.prepare
        vi.spyOn(storeA, 'prepare').mockImplementation((sql: string) => {
            if (sql.includes('COUNT(*)')) {
                countSqls.push(sql)
            }
            return originalPrepare(sql)
        })

        const withToken = { ...baseParams, revision: 'main:1' }
        expect(queryLibraryAssets(database, withToken).total).toBe(5)
        expect(countSqls).toHaveLength(1)

        countSqls.length = 0
        expect(queryLibraryAssets(database, withToken).total).toBe(5)
        expect(countSqls).toHaveLength(0)

        // 主线程令牌变化：重新 COUNT。
        expect(queryLibraryAssets(database, { ...baseParams, revision: 'main:2' }).total).toBe(5)
        expect(countSqls).toHaveLength(1)

        // 走 AlbumStore 的真实写入推进代次：令牌不变也会失效。
        countSqls.length = 0
        storeA.insertFile({
            file_id: 4,
            storage_key: 'IMG_00000004.jpg',
            mime: 'image/jpeg',
            kind: 'image',
            size: 10,
            added_at: 600,
            taken_at: 600,
        })
        expect(queryLibraryAssets(database, { ...baseParams, revision: 'main:2' }).total).toBe(6)
        expect(countSqls).toHaveLength(1)

        // 绕过 AlbumStore 直接写库：本线程代次不变；令牌不变时沿用缓存总数，令牌变化后重算。
        countSqls.length = 0
        storeA.db
            .prepare(
                `INSERT INTO main.files (file_id, storage_key, mime, kind, size, added_at, sort_at, favorite)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(5, 'RAW_00000005.jpg', 'image/jpeg', 'image', 10, 700, 700, 0)
        storeA.db
            .prepare('INSERT INTO main.file_exts (file_id, width, height) VALUES (?, ?, ?)')
            .run(5, 10, 10)
        const stale = queryLibraryAssets(database, { ...baseParams, revision: 'main:2' })
        expect(stale.total).toBe(6)
        expect(countSqls).toHaveLength(0)
        const fresh = queryLibraryAssets(database, { ...baseParams, revision: 'main:3' })
        expect(fresh.total).toBe(7)
        expect(countSqls).toHaveLength(1)

        // 无令牌时按短 TTL 缓存：连续翻页同样不重复 COUNT。
        countSqls.length = 0
        expect(queryLibraryAssets(database, baseParams).total).toBe(7)
        expect(queryLibraryAssets(database, baseParams).total).toBe(7)
        expect(countSqls).toHaveLength(1)
    })
})

describe('单册资产查询（相册筛选下推 SQL）', () => {
    /** 单册查询默认参数；albumId 由用例填写。 */
    const albumBase: Omit<AlbumAssetsQueryParams, 'albumId'> = {
        limit: 10,
        trash: false,
        favoriteOnly: false,
        tagIds: [],
        keyword: '',
        sort: 'takenAt',
        ascending: false,
        cursor: null,
    }

    it('按拍摄时间倒序分页，游标与偏移都不重不漏', () => {
        const { database, albumA, storeA } = createLibraryFixture()
        const first = queryAlbumAssets(database, { ...albumBase, albumId: albumA, limit: 2 })
        expect(first.total).toBe(3)
        expect(first.rows.map((row) => row.file_id)).toEqual([3, 1])
        expect(first.nextCursor).toBe('300:1')

        const second = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            limit: 2,
            cursor: { time: 300, seq: 1 },
        })
        expect(second.rows.map((row) => row.file_id)).toEqual([2])
        expect(second.nextCursor).toBeNull()

        const offset = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            limit: 1,
            offset: 1,
        })
        expect(offset.rows.map((row) => row.file_id)).toEqual([1])

        const ascending = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            sort: 'addedAt',
            ascending: true,
        })
        expect(ascending.rows.map((row) => row.file_id)).toEqual([1, 2, 3])

        storeA.updateFile(2, { favorite: 1 })
        const byFavorite = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            favoriteOnly: true,
        })
        expect(byFavorite.total).toBe(1)
        expect(byFavorite.rows.map((row) => row.file_id)).toEqual([2])
    })

    it('标签 AND、FTS 关键词与短词 LIKE 路径都返回正确总数', () => {
        const { database, albumA } = createLibraryFixture()
        const first = createOrGetTag(database, { albumId: albumA, name: '风景', now: 1000 })
        const second = createOrGetTag(database, { albumId: albumA, name: '海边', now: 1000 })
        attachTag(database, albumA, 1, first.id)
        attachTag(database, albumA, 1, second.id)
        attachTag(database, albumA, 2, first.id)
        const firstTagId = parseTagId(first.id, albumA)?.tagId ?? 0
        const secondTagId = parseTagId(second.id, albumA)?.tagId ?? 0

        const both = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            tagIds: [firstTagId, secondTagId],
        })
        expect(both.total).toBe(1)
        expect(both.rows.map((row) => row.file_id)).toEqual([1])

        const onlyFirst = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            tagIds: [firstTagId],
        })
        expect(onlyFirst.total).toBe(2)
        expect(onlyFirst.rows.map((row) => row.file_id)).toEqual([1, 2])

        const byFts = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            keyword: '00000002',
        })
        expect(byFts.total).toBe(1)
        expect(byFts.rows.map((row) => row.file_id)).toEqual([2])

        const byShort = queryAlbumAssets(database, {
            ...albumBase,
            albumId: albumA,
            keyword: 'mg',
        })
        expect(byShort.total).toBe(2)
        expect(byShort.rows.map((row) => row.file_id)).toEqual([1, 2])
    })

    it('回收站查询只看已删除资产', () => {
        const { database, albumA, storeA } = createLibraryFixture()
        storeA.updateFile(1, { deleted_at: 900 })
        const active = queryAlbumAssets(database, { ...albumBase, albumId: albumA })
        expect(active.total).toBe(2)
        const trash = queryAlbumAssets(database, { ...albumBase, albumId: albumA, trash: true })
        expect(trash.total).toBe(1)
        expect(trash.rows.map((row) => row.file_id)).toEqual([1])
    })
})
