import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import {
    attachTag,
    createOrGetTag,
    detachTag,
    listGlobalTags,
    listTags,
    mergeTags,
    normalizeTagKey,
    renameTag,
} from '../../../../../src/main/engine/data/tags/index.ts'

const albumId = '0a1b2c3d4e5f'
let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时数据库。
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-tags-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

/**
 * 写入几条活动资产：标签计数只统计活动资产，关联前必须先有资产行。
 *
 * @param db 数据库
 * @param seqs 资产序号
 * @returns 无
 */
function insertAssets(db: AppDatabase, seqs: readonly number[], album = albumId): void {
    const insert = db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, added_at)
         VALUES (?, ?, ?, '00000001', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1024, 1600, 1200, 1)`,
    )
    for (const seq of seqs) {
        const hex = seq.toString(16).padStart(8, '0')
        insert.run(album, seq, hex, `00000001-${album}-${hex}`, `${hex}.jpg`, `${hex}.jpg`)
    }
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('统一标签', () => {
    it('归一化名称与小写复用', () => {
        const db = createDatabase()
        const first = createOrGetTag(db, { albumId, name: ' Landscape ' })
        const second = createOrGetTag(db, { albumId, name: 'landscape' })

        expect(normalizeTagKey(' Landscape ')).toBe('landscape')
        expect(second.id).toBe(first.id)
        expect(listTags(db, albumId)).toHaveLength(1)
    })

    it('更新显示名不改变标签 ID', () => {
        const db = createDatabase()
        const created = createOrGetTag(db, { albumId, name: 'landscape' })
        const updated = createOrGetTag(db, {
            albumId,
            name: 'landscape',
            displayName: '风景',
        })

        expect(updated.id).toBe(created.id)
        expect(updated.displayName).toBe('风景')
    })

    it('按显示名复用同一标签，多语言显示名同样命中', () => {
        const db = createDatabase()
        const first = createOrGetTag(db, {
            albumId,
            name: 'landscape',
            displayName: '风景',
            displayNames: { 'en-US': 'Scenery' },
        })
        // 同显示名、不同原名：应复用同一个标签。
        const sameDisplay = createOrGetTag(db, { albumId, name: 'fengjing', displayName: '风景' })
        expect(sameDisplay.id).toBe(first.id)
        // 其它语言的显示名同样命中。
        const byTranslation = createOrGetTag(db, {
            albumId,
            name: 'scenery-view',
            displayName: 'Scenery',
        })
        expect(byTranslation.id).toBe(first.id)
        expect(listTags(db, albumId)).toHaveLength(1)
    })

    it('显示名变更后旧名不再命中、新名命中', () => {
        const db = createDatabase()
        const created = createOrGetTag(db, { albumId, name: 'landscape', displayName: '风景' })
        const renamed = renameTag(db, created.id, '风光')
        expect(renamed?.displayName).toBe('风光')
        // 旧显示名已失效：不应再复用同一个标签。
        const afterRename = createOrGetTag(db, { albumId, name: 'other', displayName: '风景' })
        expect(afterRename.id).not.toBe(created.id)
        // 新显示名命中。
        const byNewName = createOrGetTag(db, { albumId, name: 'another', displayName: '风光' })
        expect(byNewName.id).toBe(created.id)
    })

    it('历史库重开后补齐显示名索引', () => {
        const db = createDatabase()
        const path = db.path
        db.prepare(
            `INSERT INTO global_tags (id, name, name_key, display_name, display_names,
                origin, color, created_at, updated_at)
             VALUES ('legacy000001', 'legacy', 'legacy', '旧显示名', '{"en-US":"Old"}',
                'local', NULL, 1, 1)`,
        ).run()
        // 模拟旧库：没有索引行。
        db.prepare('DELETE FROM global_tag_names').run()
        db.close()
        database = undefined
        const reopened = openAppDatabase(path)
        const rows = reopened
            .prepare('SELECT display_key FROM global_tag_names WHERE tag_id = ?')
            .all('legacy000001') as { display_key: string }[]
        expect(rows.map((row) => row.display_key).sort()).toEqual(['old', '旧显示名'])
        reopened.close()
    })

    it('关联与解除维护资产计数', () => {
        const db = createDatabase()
        insertAssets(db, [1, 2])
        const tag = createOrGetTag(db, { albumId, name: 'travel' })

        expect(attachTag(db, albumId, 1, tag.id)).toBe(1)
        expect(attachTag(db, albumId, 2, tag.id)).toBe(2)
        expect(attachTag(db, albumId, 2, tag.id)).toBe(2)
        expect(detachTag(db, albumId, 2, tag.id)).toBe(1)
        expect(listTags(db, albumId)[0]?.assetCount).toBe(1)
    })

    it('合并标签迁移关联并删除源标签', () => {
        const db = createDatabase()
        insertAssets(db, [1, 2])
        const source = createOrGetTag(db, { albumId, name: 'scenery' })
        const target = createOrGetTag(db, { albumId, name: 'landscape' })
        attachTag(db, albumId, 1, source.id)
        attachTag(db, albumId, 2, source.id)
        attachTag(db, albumId, 2, target.id)

        const count = mergeTags(db, source.id, target.id)

        expect(count).toBe(2)
        const tags = listTags(db, albumId)
        expect(tags.map((tag) => tag.id)).toEqual([target.id])
    })

    it('拒绝空名称与自身合并', () => {
        const db = createDatabase()
        expect(() => createOrGetTag(db, { albumId, name: '   ' })).toThrow(RangeError)
        const tag = createOrGetTag(db, { albumId, name: 'tag' })
        expect(() => mergeTags(db, tag.id, tag.id)).toThrow(RangeError)
    })

    it('跨相册同名标签共用一个全局标签', () => {
        const db = createDatabase()
        const other = 'ffeeddccbbaa'
        insertAssets(db, [1])
        insertAssets(db, [7], other)
        const first = createOrGetTag(db, { albumId, name: 'travel' })
        const second = createOrGetTag(db, { albumId: other, name: 'Travel' })

        expect(second.id).toBe(first.id)
        attachTag(db, albumId, 1, first.id)
        attachTag(db, other, 7, first.id)

        // 相册缓存只展示本相册用到的标签，并只统计本相册数量。
        expect(listTags(db, albumId)).toHaveLength(1)
        expect(listTags(db, albumId)[0]?.assetCount).toBe(1)
        expect(listTags(db, other)[0]?.assetCount).toBe(1)
        // 全局标签统计所有相册。
        expect(listGlobalTags(db)[0]?.assetCount).toBe(2)
    })
})
