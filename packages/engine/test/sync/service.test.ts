import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAlbumData } from '@picturex/core/album'
import { openAppDatabase, type AppDatabase } from '@picturex/core/db'
import { emit } from '@picturex/core/hooks'
import { createOrGetTag } from '@picturex/core/tags'
import { appendJournalRecords, readJournal } from '../../src/sync/journal.ts'
import { createSyncService, type SyncService } from '../../src/sync/service.ts'

const albumId = '0a1b2c3d4e5f'
const deviceA = '7a3f91c2'
const deviceB = '3b2a1908'

let workDir: string | undefined
let root: string | undefined
let database: AppDatabase | undefined
let service: SyncService | undefined

/**
 * 建一个带本地相册与一条资产的临时引擎数据目录。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-sync-service-'))
    root = join(workDir, 'album')
    mkdirSync(root, { recursive: true })
    createAlbumData(join(root, '.px'), { id: albumId, name: '同步相册' }, root)
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, kind, format_version, revision,
                capabilities_json, status, last_opened_at)
             VALUES (?, ?, '同步相册', 'owned', 0, 0, '{}', 'online', 1)`,
        )
        .run(albumId, root)
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, 1, '00000001', ?, ?, '0000/00000001.jpg', '00000001.jpg',
                'jpg', 'image/jpeg', 'image', 10, 100, 80, 1, 1)`,
        )
        .run(albumId, deviceA, `${deviceA}-${albumId}-00000001`)
    service = createSyncService({
        database,
        deviceId: deviceA,
        logger: { info: () => {}, warn: () => {} },
    })
    service.start()
    return database
}

afterEach(() => {
    service?.stop()
    service = undefined
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
        root = undefined
    }
})

describe('同步服务', () => {
    it('本地字段变更写入本机日志段，且不影响数据库写入路径', () => {
        createFixture()
        emit('asset.field', { albumId, seq: 1, field: 'favorite', value: true })

        const journal = readJournal(root as string, deviceA)
        expect(journal.segments).toHaveLength(1)
        expect(journal.records).toHaveLength(1)
        expect(journal.records[0]).toMatchObject({
            entity: 'asset_field',
            key: [albumId, '00000001', 'favorite'],
            value: true,
        })
    })

    it('合并其他设备的记录并更新同步状态', () => {
        const db = createFixture()
        emit('asset.field', { albumId, seq: 1, field: 'favorite', value: false })
        appendJournalRecords(root as string, deviceB, [
            {
                hlc: [2000, 0, deviceB],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'favorite'],
                value: true,
            },
        ])

        const result = service?.sync(albumId)
        expect(result).toMatchObject({ applied: 1, conflicts: 0, devices: 2 })
        const row = db
            .prepare('SELECT favorite, meta_json FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { favorite: number; meta_json: string }
        expect(row.favorite).toBe(1)

        const status = service?.status(albumId)
        expect(status?.devices.map((device) => device.id).sort()).toEqual([deviceA, deviceB].sort())
        expect(status?.lastSyncedAt).toBeGreaterThan(0)
    })

    it('恢复事件写入 asset_restore 记录', () => {
        createFixture()
        emit('asset.restored', { albumId, seq: 1 })

        const journal = readJournal(root as string, deviceA)
        expect(journal.records).toHaveLength(1)
        expect(journal.records[0]).toMatchObject({
            entity: 'asset_restore',
            key: [albumId, '00000001'],
        })
    })

    it('标签关联同时写入标签定义与关联记录', () => {
        const db = createFixture()
        const tag = createOrGetTag(db, { name: '海边', now: 1 })
        emit('asset.tag', { albumId, seq: 1, tagId: tag.id, present: true })

        const journal = readJournal(root as string, deviceA)
        expect(journal.records.map((record) => record.entity)).toEqual(['tag', 'asset_tag'])
        expect(journal.records[0]?.fields).toMatchObject({ name: '海边' })
    })

    it('只允许本地相册同步', () => {
        const db = createFixture()
        db.prepare("UPDATE albums SET kind = 'linked' WHERE id = ?").run(albumId)
        expect(() => service?.sync(albumId)).toThrow('只有本地相册参与同步')
    })

    it('重复同步只重放新增记录，游标持久化在本地库', () => {
        const db = createFixture()
        appendJournalRecords(root as string, deviceB, [
            {
                hlc: [2000, 0, deviceB],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'favorite'],
                value: true,
            },
        ])

        expect(service?.sync(albumId)).toMatchObject({ applied: 1 })
        // 同一段内容未变：第二次同步不再重放，但仍然报告设备数。
        expect(service?.sync(albumId)).toMatchObject({ applied: 0, devices: 1 })

        const checkpoint = db
            .prepare('SELECT value FROM kv WHERE key = ?')
            .get(`sync.checkpoint.${albumId}`) as { value: string } | undefined
        expect(checkpoint).toBeDefined()
        expect(JSON.parse(checkpoint?.value ?? '{}')).toMatchObject({ version: 1 })

        // 新段到达后仍然能被读到。
        appendJournalRecords(root as string, deviceB, [
            {
                hlc: [3000, 0, deviceB],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'rating'],
                value: 5,
            },
        ])
        expect(service?.sync(albumId)).toMatchObject({ applied: 1 })
    })
})
