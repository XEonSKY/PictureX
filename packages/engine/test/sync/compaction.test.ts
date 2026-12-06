import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAlbumPackage } from '@picturex/core/album'
import { openAppDatabase, type AppDatabase } from '@picturex/core/db'
import {
    acquireCompactionLease,
    compactAlbum,
    readCompactionLease,
    releaseCompactionLease,
    renewCompactionLease,
} from '../../src/sync/compaction.ts'
import {
    appendJournalRecords,
    listJournalSegments,
    sealJournalSegment,
} from '../../src/sync/journal.ts'

const deviceA = '7a3f91c2'
const deviceB = '3b2a1908'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建相册包与配套数据库。
 *
 * @returns 相册根目录与相册 ID
 */
function createAlbum(): { root: string; albumId: string } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-compaction-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '旅行', now: 1000 })
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, ?, '旅行', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(album.manifest.id, root)
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, 1, '00000001', ?, ?, '0000/00000001.jpg', '00000001.jpg',
                'jpg', 'image/jpeg', 'image', 10, 100, 80, 1, 1)`,
        )
        .run(album.manifest.id, deviceA, `${deviceA}-${album.manifest.id}-00000001`)
    return { root, albumId: album.manifest.id }
}

/**
 * 读取资产的收藏状态。
 *
 * @param albumId 相册 ID
 * @returns 收藏值
 */
function favoriteOf(albumId: string): number {
    return (
        database!
            .prepare('SELECT favorite FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { favorite: number }
    ).favorite
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('压缩租约', () => {
    it('其他设备在租期内无法获取，过期后可获取', () => {
        const { root } = createAlbum()
        const first = acquireCompactionLease(root, deviceA, { now: 1000, ttlMs: 1000 })
        expect(first).not.toBeNull()
        expect(acquireCompactionLease(root, deviceB, { now: 1500, ttlMs: 1000 })).toBeNull()
        expect(acquireCompactionLease(root, deviceB, { now: 2001, ttlMs: 1000 })).toMatchObject({
            deviceId: deviceB,
        })
        expect(readCompactionLease(root)).toMatchObject({ deviceId: deviceB })
    })

    it('续期与释放只对持有者生效', () => {
        const { root } = createAlbum()
        acquireCompactionLease(root, deviceA, { now: 1000, ttlMs: 1000 })
        expect(renewCompactionLease(root, deviceB, { now: 1200, ttlMs: 500 })).toBeNull()
        expect(renewCompactionLease(root, deviceA, { now: 1200, ttlMs: 2000 })).toMatchObject({
            expiresAt: 3200,
        })
        expect(releaseCompactionLease(root, deviceB)).toBe(false)
        expect(releaseCompactionLease(root, deviceA)).toBe(true)
        expect(readCompactionLease(root)).toBeNull()
    })
})

describe('压缩', () => {
    it('生成新快照、切换清单并删除已合并日志段', () => {
        const { root, albumId } = createAlbum()
        const db = database!
        appendJournalRecords(root, deviceA, [
            {
                hlc: [1000, 0, deviceA],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'favorite'],
                value: true,
            },
        ])
        appendJournalRecords(root, deviceB, [
            {
                hlc: [1001, 0, deviceB],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'favorite'],
                value: false,
            },
        ])
        // 只有已封段才会被压缩清理，模拟设备写完一轮后封段轮转。
        for (const device of [deviceA, deviceB]) {
            for (const segment of listJournalSegments(root, device)) {
                sealJournalSegment(segment.path)
            }
        }

        const result = compactAlbum({ database: db, root, deviceId: deviceA, now: 5000 })

        expect(result.revision).toBe(1)
        expect(result.includedSegments).toHaveLength(2)
        expect(result.removedSegments).toHaveLength(2)
        expect(listJournalSegments(root, deviceA)).toHaveLength(0)
        expect(listJournalSegments(root, deviceB)).toHaveLength(0)
        expect(readCompactionLease(root)).toBeNull()

        const manifest = JSON.parse(readFileSync(join(root, '.px', 'album.json'), 'utf8')) as {
            revision: number
            snapshot: string
            snapshotSha256: string
            includedSegments: { device: string; file: string }[]
            counts: { assets: number }
            maxAssetSeq: number
        }
        expect(manifest.revision).toBe(1)
        expect(manifest.snapshot).toContain('metadata/snapshot-00000001-7a3f91c2.db')
        expect(manifest.snapshotSha256).toHaveLength(64)
        expect(manifest.includedSegments.map((segment) => segment.device).sort()).toEqual(
            [deviceB, deviceA].sort(),
        )
        expect(manifest.counts.assets).toBe(1)
        expect(manifest.maxAssetSeq).toBe(1)
    })

    it('压缩保留尚未封段的活动段', () => {
        const { root, albumId } = createAlbum()
        appendJournalRecords(root, deviceA, [
            {
                hlc: [1000, 0, deviceA],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'favorite'],
                value: true,
            },
        ])

        const result = compactAlbum({ database: database!, root, deviceId: deviceA, now: 5000 })
        expect(result.includedSegments).toHaveLength(0)
        expect(result.removedSegments).toHaveLength(0)
        // 活动段仍可能被追加，压缩不能删它。
        expect(listJournalSegments(root, deviceA)).toHaveLength(1)
    })

    it('只合并已封段，活动段等到封段后再压缩', () => {
        const { root, albumId } = createAlbum()
        const active = appendJournalRecords(root, deviceA, [
            {
                hlc: [1000, 0, deviceA],
                op: 'set',
                entity: 'asset_field',
                key: [albumId, '00000001', 'favorite'],
                value: true,
            },
        ])

        compactAlbum({ database: database!, root, deviceId: deviceA, now: 5000 })
        // 活动段内容尚未合并进快照，但段文件保留，后续仍能同步。
        expect(favoriteOf(albumId)).toBe(0)
        expect(listJournalSegments(root, deviceA).map((entry) => entry.path)).toEqual([active.path])

        sealJournalSegment(active.path)
        const second = compactAlbum({ database: database!, root, deviceId: deviceA, now: 6000 })
        expect(favoriteOf(albumId)).toBe(1)
        expect(second.removedSegments).toEqual([active.path])
        expect(listJournalSegments(root, deviceA)).toHaveLength(0)
    })

    it('租约被占用时拒绝压缩', () => {
        const { root } = createAlbum()
        acquireCompactionLease(root, deviceB, { now: 1000, ttlMs: 10_000 })
        expect(() =>
            compactAlbum({ database: database!, root, deviceId: deviceA, now: 2000 }),
        ).toThrow('压缩租约')
    })
})
