import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import {
    deleteAlbumTag,
    mergeAssetTags,
    renameAlbumTag,
} from '../../../../../src/main/engine/data/tags/asset-tags.ts'
import {
    applyAssetTagIds,
    applyAssetTags,
    createOrGetTag,
    deleteTag,
    getAssetTags,
    listAssetTagIds,
    mergeAssetTagIds,
    removeAssetTagIds,
    renameTag,
    resolveTagIds,
    searchTags,
} from '../../../../../src/main/engine/data/tags/index.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时标签数据库。
 *
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-asset-tags-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('资产标签', () => {
    it('创建标签并绑定到资产', () => {
        const db = createDatabase()
        const tags = applyAssetTags(db, albumId, 1, ['Travel', '风景'])

        expect(tags).toHaveLength(2)
        expect(tags.map((tag) => tag.name).sort()).toEqual(['Travel', '风景'].sort())
        expect(tags.every((tag) => tag.origin === 'local')).toBe(true)

        const ids = listAssetTagIds(db, albumId, 1)
        expect(ids).toHaveLength(2)
        expect(
            getAssetTags(db, albumId, 1)
                .map((tag) => tag.id)
                .sort(),
        ).toEqual(ids.slice().sort())
    })

    it('重复绑定保持幂等', () => {
        const db = createDatabase()
        // tag_counts 触发器只统计活动资产的绑定，先落一行资产。
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, 1, '00000001', '7a3f91c2', ?, '0000/00000001.jpg', '00000001.jpg',
                'jpg', 'image/jpeg', 'image', 10, 100, 80, 1, 1)`,
        ).run(albumId, `7a3f91c2-${albumId}-00000001`)
        applyAssetTags(db, albumId, 1, ['travel'])
        const again = applyAssetTags(db, albumId, 1, ['travel'])

        expect(again).toHaveLength(1)
        expect(again[0]?.assetCount).toBe(1)
        expect(listAssetTagIds(db, albumId, 1)).toHaveLength(1)
    })

    it('移除未保留的标签绑定', () => {
        const db = createDatabase()
        applyAssetTags(db, albumId, 1, ['keep', 'drop'])
        const remaining = applyAssetTags(db, albumId, 1, ['keep'])

        expect(remaining.map((tag) => tag.name)).toEqual(['keep'])
        expect(listAssetTagIds(db, albumId, 1)).toHaveLength(1)
        expect(applyAssetTags(db, albumId, 1, [])).toEqual([])
    })

    it('合并写入只新增标签，保留已有自定义标签', () => {
        const db = createDatabase()
        applyAssetTags(db, albumId, 1, ['自定义'])
        const merged = mergeAssetTags(db, albumId, 1, ['猫'])

        expect(merged.map((tag) => tag.name).sort()).toEqual(['自定义', '猫'].sort())
        expect(getAssetTags(db, albumId, 1)).toHaveLength(2)
        // 重复合并不产生重复绑定。
        expect(mergeAssetTags(db, albumId, 1, ['猫', '猫'])).toHaveLength(2)
        expect(listAssetTagIds(db, albumId, 1)).toHaveLength(2)
    })

    it('合并写入空标签名数组时保持既有绑定不变', () => {
        const db = createDatabase()
        applyAssetTags(db, albumId, 1, ['自定义'])

        const kept = mergeAssetTags(db, albumId, 1, [])
        expect(kept.map((tag) => tag.name)).toEqual(['自定义'])
        expect(listAssetTagIds(db, albumId, 1)).toHaveLength(1)
    })

    it('覆盖写入仍会解绑目标集合之外的标签', () => {
        const db = createDatabase()
        applyAssetTags(db, albumId, 1, ['自定义', '猫'])
        const applied = applyAssetTags(db, albumId, 1, ['猫'])

        expect(applied.map((tag) => tag.name)).toEqual(['猫'])
        expect(getAssetTags(db, albumId, 1)).toHaveLength(1)
        expect(listAssetTagIds(db, albumId, 1)).toHaveLength(1)
    })

    it('删除标签后关联清空', () => {
        const db = createDatabase()
        const [tag] = applyAssetTags(db, albumId, 1, ['keep'])
        applyAssetTags(db, albumId, 2, ['keep'])
        if (!tag) {
            throw new Error('标签未创建')
        }

        expect(deleteTag(db, tag.id)).toBe(true)
        expect(getAssetTags(db, albumId, 1)).toEqual([])
        expect(getAssetTags(db, albumId, 2)).toEqual([])
        expect(listAssetTagIds(db, albumId, 1)).toEqual([])
        expect(deleteTag(db, tag.id)).toBe(false)
    })

    it('重命名标签显示名', () => {
        const db = createDatabase()
        const [tag] = applyAssetTags(db, albumId, 1, ['travel'])
        if (!tag) {
            throw new Error('标签未创建')
        }

        const updated = renameTag(db, tag.id, '旅行', 12345)
        expect(updated?.displayName).toBe('旅行')
        expect(updated?.updatedAt).toBe(12345)
        expect(getAssetTags(db, albumId, 1)[0]?.displayName).toBe('旅行')
        expect(renameTag(db, 'missing', 'x')).toBeNull()
    })

    describe('相册内标签编辑', () => {
        const otherAlbum = 'aaaabbbbcccc'

        it('重命名只改写本相册的图片，其它相册保持原标签', () => {
            const db = createDatabase()
            const [tag] = applyAssetTags(db, albumId, 1, ['travel'])
            applyAssetTags(db, otherAlbum, 1, ['travel'])
            if (!tag) {
                throw new Error('标签未创建')
            }

            const result = renameAlbumTag(db, albumId, tag.id, '旅行')
            expect(result?.tag.displayName).toBe('旅行')
            expect(result?.moved).toBe(1)
            expect(result?.deletedSource).toBe(false)
            expect(getAssetTags(db, albumId, 1).map((item) => item.displayName)).toEqual(['旅行'])
            expect(getAssetTags(db, otherAlbum, 1).map((item) => item.displayName)).toEqual([
                'travel',
            ])
        })

        it('两个相册都改写后删除原标签', () => {
            const db = createDatabase()
            const [tag] = applyAssetTags(db, albumId, 1, ['travel'])
            applyAssetTags(db, otherAlbum, 1, ['travel'])
            if (!tag) {
                throw new Error('标签未创建')
            }

            expect(renameAlbumTag(db, albumId, tag.id, '旅行')?.deletedSource).toBe(false)
            // 原标签仍被 otherAlbum 使用；再次在 otherAlbum 内改名后才失去全部引用。
            expect(renameAlbumTag(db, otherAlbum, tag.id, '旅')?.deletedSource).toBe(true)
            expect(getAssetTags(db, otherAlbum, 1).map((item) => item.displayName)).toEqual(['旅'])
        })

        it('删除只解除本相册绑定，最后一个引用消失时才删除标签', () => {
            const db = createDatabase()
            const [tag] = applyAssetTags(db, albumId, 1, ['keep'])
            applyAssetTags(db, otherAlbum, 1, ['keep'])
            if (!tag) {
                throw new Error('标签未创建')
            }

            const first = deleteAlbumTag(db, albumId, tag.id)
            expect(first).toEqual({ id: tag.id, removed: 1, deleted: false })
            expect(getAssetTags(db, albumId, 1)).toEqual([])
            expect(getAssetTags(db, otherAlbum, 1)).toHaveLength(1)

            const second = deleteAlbumTag(db, otherAlbum, tag.id)
            expect(second).toEqual({ id: tag.id, removed: 1, deleted: true })
            expect(searchTags(db, albumId, 'keep')).toEqual([])
        })

        it('未知标签返回 null', () => {
            const db = createDatabase()
            expect(renameAlbumTag(db, albumId, 'missing', 'x')).toBeNull()
            expect(deleteAlbumTag(db, albumId, 'missing')).toBeNull()
        })
    })

    it('按名称与显示名大小写不敏感搜索', () => {
        const db = createDatabase()
        applyAssetTags(db, albumId, 1, ['Travel'])
        createOrGetTag(db, { albumId, name: 'scenery', displayName: '风景' })

        expect(searchTags(db, albumId, 'TRAV').map((tag) => tag.name)).toEqual(['Travel'])
        expect(searchTags(db, albumId, '风景').map((tag) => tag.name)).toEqual(['scenery'])
        expect(searchTags(db, albumId, 'zzz')).toEqual([])
        expect(searchTags(db, albumId, '   ')).toHaveLength(2)
    })
})

describe('按 ID 批量写入', () => {
    it('整批解析同名标签只创建一次', () => {
        const db = createDatabase()
        const ids = resolveTagIds(db, albumId, ['海边', '日落', '海边'])
        expect(ids).toHaveLength(2)
        expect(resolveTagIds(db, albumId, ['海边', '日落'])).toEqual(ids)

        const count = db.prepare('SELECT COUNT(*) AS total FROM global_tags').get() as {
            total: number
        }
        expect(count.total).toBe(2)
    })

    it('覆盖写入会解绑不在目标集合内的标签', () => {
        const db = createDatabase()
        const [trip, beach] = resolveTagIds(db, albumId, ['旅行', '海边'])
        applyAssetTagIds(db, albumId, 1, [trip as string, beach as string])
        expect(
            getAssetTags(db, albumId, 1)
                .map((tag) => tag.name)
                .sort(),
        ).toEqual(['海边', '旅行'].sort())

        applyAssetTagIds(db, albumId, 1, [trip as string])
        expect(getAssetTags(db, albumId, 1).map((tag) => tag.name)).toEqual(['旅行'])
    })

    it('合并写入只增不减，移除按 ID 生效', () => {
        const db = createDatabase()
        const [trip, beach] = resolveTagIds(db, albumId, ['旅行', '海边'])
        mergeAssetTagIds(db, albumId, 2, [trip as string])
        mergeAssetTagIds(db, albumId, 2, [trip as string, beach as string])
        expect(getAssetTags(db, albumId, 2)).toHaveLength(2)

        removeAssetTagIds(db, albumId, 2, [beach as string])
        expect(getAssetTags(db, albumId, 2).map((tag) => tag.name)).toEqual(['旅行'])
    })
})
