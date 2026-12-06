import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '@picturex/core/db'
import { attachTag, createOrGetTag } from '@picturex/core/tags'
import { applyJournalRecords, assetFieldRecord, assetTagRecord } from '../../src/sync/merge.ts'
import type { JournalRecordInput } from '../../src/sync/journal.ts'

const albumId = '0a1b2c3d4e5f'
const deviceA = '7a3f91c2'
const deviceB = '3b2a1908'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建带一条资产的临时数据库。
 *
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-merge-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, '', '相册', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId)
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, 1, '00000001', ?, ?, '0000/00000001.jpg', '00000001.jpg',
                'jpg', 'image/jpeg', 'image', 10, 100, 80, 1, 1)`,
        )
        .run(albumId, deviceA, `${deviceA}-${albumId}-00000001`)
    return database
}

/**
 * 读取资产收藏状态。
 *
 * @param db 数据库
 * @returns 收藏标记
 */
function favoriteOf(db: AppDatabase): number {
    const row = db
        .prepare('SELECT favorite FROM assets WHERE album_id = ? AND seq = 1')
        .get(albumId) as { favorite: number }
    return row.favorite
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('合并', () => {
    it('字段级最后写入优先，旧记录被跳过', () => {
        const db = createDatabase()
        const newer: JournalRecordInput = assetFieldRecord(albumId, '00000001', 'favorite', true, [
            2000,
            0,
            deviceB,
        ])
        const older: JournalRecordInput = assetFieldRecord(albumId, '00000001', 'favorite', false, [
            1000,
            0,
            deviceA,
        ])

        const first = applyJournalRecords(db, albumId, [newer, older])
        expect(favoriteOf(db)).toBe(1)
        expect(first.applied).toBe(2)

        const second = applyJournalRecords(db, albumId, [
            assetFieldRecord(albumId, '00000001', 'favorite', false, [1500, 0, deviceA]),
        ])
        expect(favoriteOf(db)).toBe(1)
        expect(second.applied).toBe(0)
    })

    it('元数据字段写入 meta_json', () => {
        const db = createDatabase()
        applyJournalRecords(db, albumId, [
            assetFieldRecord(albumId, '00000001', 'description', '海边', [1000, 0, deviceA]),
            assetFieldRecord(albumId, '00000001', 'rating', 5, [1000, 1, deviceA]),
        ])

        const row = db
            .prepare('SELECT meta_json FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { meta_json: string }
        expect(JSON.parse(row.meta_json)).toMatchObject({ description: '海边', rating: 5 })
    })

    it('标签关联增删集合合并并维护计数', () => {
        const db = createDatabase()
        const tag = createOrGetTag(db, { albumId, name: 'travel' })

        applyJournalRecords(db, albumId, [
            assetTagRecord(albumId, '00000001', tag.id, true, [1000, 0, deviceA]),
        ])
        expect(
            db
                .prepare('SELECT asset_count FROM tags WHERE album_id = ? AND id = ?')
                .get(albumId, tag.id),
        ).toMatchObject({ asset_count: 1 })

        applyJournalRecords(db, albumId, [
            assetTagRecord(albumId, '00000001', tag.id, false, [1001, 0, deviceB]),
        ])
        expect(
            db.prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE album_id = ?').get(albumId),
        ).toMatchObject({ total: 0 })
    })

    it('同一标签一百条关联合并后计数正确', () => {
        const db = createDatabase()
        const tag = createOrGetTag(db, { albumId, name: 'bulk' })
        const insertAsset = db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 10, 100, 80, 1, 1)`,
        )
        const records: JournalRecordInput[] = []
        for (let seq = 2; seq <= 101; seq += 1) {
            const hex = seq.toString(16).padStart(8, '0')
            insertAsset.run(
                albumId,
                seq,
                hex,
                deviceA,
                `${deviceA}-${albumId}-${hex}`,
                `0000/${hex}.jpg`,
                `${hex}.jpg`,
            )
            // 计数改为批末统一重算，这里验证批量写入后仍然收敛到正确值。
            records.push(assetTagRecord(albumId, hex, tag.id, true, [1000 + seq, 0, deviceA]))
        }

        applyJournalRecords(db, albumId, records)

        expect(
            db
                .prepare('SELECT asset_count FROM tags WHERE album_id = ? AND id = ?')
                .get(albumId, tag.id),
        ).toMatchObject({ asset_count: 100 })
        expect(
            db.prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE album_id = ?').get(albumId),
        ).toMatchObject({ total: 100 })
    })

    it('墓碑优先，删除后字段写入被忽略', () => {
        const db = createDatabase()
        applyJournalRecords(db, albumId, [
            { hlc: [3000, 0, deviceB], op: 'delete', entity: 'asset', key: [albumId, '00000001'] },
        ])
        const removed = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { deleted_at: number | null }
        expect(removed.deleted_at).toBe(3000)

        const result = applyJournalRecords(db, albumId, [
            assetFieldRecord(albumId, '00000001', 'favorite', true, [4000, 0, deviceA]),
        ])
        expect(result.applied).toBe(0)
        expect(favoriteOf(db)).toBe(0)
    })

    it('并发同名标签保留最早并记录冲突', () => {
        const db = createDatabase()
        const local = createOrGetTag(db, { albumId, name: '风景' })
        const remoteTagId = 'aabbccddeeff'

        const result = applyJournalRecords(db, albumId, [
            {
                hlc: [5000, 0, deviceB],
                op: 'set',
                entity: 'tag',
                key: [albumId, remoteTagId],
                fields: { name: '风景', displayName: '风景' },
            },
        ])

        expect(result.conflicts).toBe(1)
        const conflicts = db
            .prepare('SELECT COUNT(*) AS total FROM conflicts WHERE album_id = ?')
            .get(albumId) as { total: number }
        expect(conflicts.total).toBe(1)
        expect(
            db.prepare('SELECT COUNT(*) AS total FROM tags WHERE album_id = ?').get(albumId),
        ).toMatchObject({ total: 1 })
        expect(
            db
                .prepare('SELECT id FROM tags WHERE album_id = ? AND name_key = ?')
                .get(albumId, '风景'),
        ).toMatchObject({ id: local.id })
    })

    it('单条坏记录只被跳过，合法记录照常提交', () => {
        const db = createDatabase()

        const result = applyJournalRecords(db, albumId, [
            // 坏 HLC：无法解析时钟。
            {
                hlc: 'not-an-hlc',
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001'],
                value: { favorite: true },
            },
            // 合法记录紧跟其后，不能被前一条坏数据拖垮。
            assetFieldRecord(albumId, '00000001', 'favorite', true, [1000, 0, deviceA]),
        ] as JournalRecordInput[])

        expect(result.applied).toBe(1)
        expect(result.ignored).toBe(1)
        expect(favoriteOf(db)).toBe(1)
    })

    it('asset 非删除记录计入 ignored 且不改动资产', () => {
        const db = createDatabase()

        const result = applyJournalRecords(db, albumId, [
            { hlc: [2000, 0, deviceB], op: 'set', entity: 'asset', key: [albumId, '00000001'] },
        ])

        // 资产本体由目录扫描负责，日志不承载新增；显式计为 ignored 便于排障。
        expect(result.applied).toBe(0)
        expect(result.ignored).toBe(1)
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { deleted_at: number | null }
        expect(row.deleted_at).toBeNull()
    })

    it('较新的恢复记录清除墓碑，之后的字段写入重新生效', () => {
        const db = createDatabase()
        const deleted: JournalRecordInput = {
            hlc: [1000, 0, deviceA],
            op: 'delete',
            entity: 'asset',
            key: [albumId, '00000001'],
        }
        const restored: JournalRecordInput = {
            hlc: [2000, 0, deviceB],
            op: 'set',
            entity: 'asset_restore',
            key: [albumId, '00000001'],
        }
        const favorite = assetFieldRecord(albumId, '00000001', 'favorite', true, [3000, 0, deviceB])

        const result = applyJournalRecords(db, albumId, [deleted, restored, favorite])
        expect(result.applied).toBe(3)
        expect(favoriteOf(db)).toBe(1)
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { deleted_at: number | null }
        expect(row.deleted_at).toBeNull()
        const tombstone = db
            .prepare(
                "SELECT COUNT(*) AS total FROM tombstones WHERE album_id = ? AND entity = 'asset'",
            )
            .get(albumId) as { total: number }
        expect(tombstone.total).toBe(0)
    })

    it('同名标签冲突时把远端关联映射到本地标签', () => {
        const db = createDatabase()
        // 本地已把「风景」挂在资产 1 上，远端设备独立创建了同名的另一个 ID。
        const local = createOrGetTag(db, { name: '风景', origin: 'local' })
        attachTag(db, albumId, 1, local.id, 1)
        const remoteTagId = 'ffffffffffffffff'

        const result = applyJournalRecords(db, albumId, [
            {
                hlc: [1000, 0, deviceB],
                op: 'set',
                entity: 'tag',
                key: [albumId, remoteTagId],
                fields: { name: '风景', displayName: '风景' },
            },
            {
                hlc: [1001, 0, deviceB],
                op: 'set',
                entity: 'tag',
                key: [albumId, remoteTagId],
                fields: { name: '风景', displayName: '风景' },
            },
            assetTagRecord(albumId, '00000001', remoteTagId, true, [1002, 0, deviceB]),
        ])

        // 冲突只登记一次，第二条标签记录不再重复写入。
        expect(result.conflicts).toBe(1)
        const links = db
            .prepare('SELECT tag_id FROM asset_tags WHERE album_id = ? AND asset_seq = 1')
            .all(albumId) as { tag_id: string }[]
        expect(links.map((row) => row.tag_id)).toEqual([local.id])
        const tags = db
            .prepare('SELECT id FROM tags WHERE album_id = ? AND name_key = ?')
            .all(albumId, '风景') as { id: string }[]
        expect(tags.map((row) => row.id)).toEqual([local.id])
        const conflicts = db
            .prepare(
                "SELECT COUNT(*) AS total FROM conflicts WHERE album_id = ? AND entity = 'tag'",
            )
            .get(albumId) as { total: number }
        expect(conflicts.total).toBe(1)
    })

    it('标签定义缺失时不写入悬空关联', () => {
        const db = createDatabase()

        const result = applyJournalRecords(db, albumId, [
            assetTagRecord(albumId, '00000001', 'feedfacefeedface', true, [1000, 0, deviceB]),
        ])

        expect(result.applied).toBe(0)
        expect(result.skipped).toBe(1)
        const links = db
            .prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE album_id = ?')
            .get(albumId) as { total: number }
        expect(links.total).toBe(0)
    })

    it('批末清理历史遗留的悬空关联与计数', () => {
        const db = createDatabase()
        // 模拟旧版本合并留下的孤儿关联与计数行。
        db.prepare(
            `INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at)
             VALUES (?, 1, 'deadbeefdeadbeef', 1)`,
        ).run(albumId)
        expect(
            (
                db
                    .prepare('SELECT assets FROM tag_counts WHERE tag_id = ?')
                    .get('deadbeefdeadbeef') as { assets: number }
            ).assets,
        ).toBe(1)

        applyJournalRecords(db, albumId, [
            assetFieldRecord(albumId, '00000001', 'favorite', true, [2000, 0, deviceB]),
        ])

        const links = db
            .prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE album_id = ?')
            .get(albumId) as { total: number }
        expect(links.total).toBe(0)
        const counts = db
            .prepare('SELECT COUNT(*) AS total FROM tag_counts WHERE tag_id = ?')
            .get('deadbeefdeadbeef') as { total: number }
        expect(counts.total).toBe(0)
    })

    it('早于墓碑的恢复记录被忽略', () => {
        const db = createDatabase()
        const restored: JournalRecordInput = {
            hlc: [1000, 0, deviceA],
            op: 'set',
            entity: 'asset_restore',
            key: [albumId, '00000001'],
        }
        const deleted: JournalRecordInput = {
            hlc: [2000, 0, deviceB],
            op: 'delete',
            entity: 'asset',
            key: [albumId, '00000001'],
        }

        applyJournalRecords(db, albumId, [restored, deleted])
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { deleted_at: number | null }
        expect(row.deleted_at).toBe(2000)
    })

    it('跨批次迟到的旧删除记录不会覆盖较新的恢复', () => {
        const db = createDatabase()
        const deleted: JournalRecordInput = {
            hlc: [1000, 0, deviceA],
            op: 'delete',
            entity: 'asset',
            key: [albumId, '00000001'],
        }
        const restored: JournalRecordInput = {
            hlc: [2000, 0, deviceB],
            op: 'set',
            entity: 'asset_restore',
            key: [albumId, '00000001'],
        }
        // 先同步删除与恢复，资产回到库中。
        applyJournalRecords(db, albumId, [deleted, restored])
        expect(
            (
                db
                    .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
                    .get(albumId) as { deleted_at: number | null }
            ).deleted_at,
        ).toBeNull()

        // 另一台设备的旧删除记录晚到一个批次，不能把恢复结果顶掉。
        applyJournalRecords(db, albumId, [deleted])
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { deleted_at: number | null }
        expect(row.deleted_at).toBeNull()
    })

    it('恢复之后较新的删除记录仍然生效', () => {
        const db = createDatabase()
        const restored: JournalRecordInput = {
            hlc: [1000, 0, deviceB],
            op: 'set',
            entity: 'asset_restore',
            key: [albumId, '00000001'],
        }
        const deleted: JournalRecordInput = {
            hlc: [2000, 0, deviceA],
            op: 'delete',
            entity: 'asset',
            key: [albumId, '00000001'],
        }
        applyJournalRecords(db, albumId, [restored])
        applyJournalRecords(db, albumId, [deleted])
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { deleted_at: number | null }
        expect(row.deleted_at).toBe(2000)
    })
})
