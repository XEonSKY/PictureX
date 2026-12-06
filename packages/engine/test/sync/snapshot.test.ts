import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '@picturex/core/db'
import { attachTag, createOrGetTag } from '@picturex/core/tags'
import { createSnapshot, loadSnapshot, verifySnapshot } from '../../src/sync/index.ts'

const albumId = '0a1b2c3d4e5f'
const machineId = '7a3f91c2'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建带示例资产与标签的临时数据库。
 * @param root 相册根目录
 * @returns 数据库
 */
function createDatabase(root: string): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-snapshot-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, ?, '相册', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId, root)
    const insertAsset = database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, taken_at, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 10, 100, 80, ?, ?)`,
    )
    for (let seq = 1; seq <= 3; seq += 1) {
        const hex = seq.toString(16).padStart(8, '0')
        insertAsset.run(
            albumId,
            seq,
            hex,
            machineId,
            `${machineId}-${albumId}-${hex}`,
            `0000/${hex}.jpg`,
            `${hex}.jpg`,
            seq,
            seq,
        )
    }
    const tag = createOrGetTag(database, { albumId, name: 'travel' })
    attachTag(database, albumId, 1, tag.id)
    attachTag(database, albumId, 2, tag.id)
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

describe('快照', () => {
    it('生成快照并校验 SHA-256', () => {
        const root = join(mkdtempSync(join(tmpdir(), 'picturex-root-')), 'album')
        const db = createDatabase(root)

        const snapshot = createSnapshot(db, {
            albumId,
            deviceId: machineId,
            revision: 1,
            root,
        })

        expect(snapshot.path).toContain('snapshot-00000001-7a3f91c2.db')
        expect(verifySnapshot(snapshot.path, snapshot.sha256)).toBe(true)
        expect(verifySnapshot(snapshot.path, 'deadbeef')).toBe(false)
    })

    it('快照往返一致且可回载', () => {
        const root = join(mkdtempSync(join(tmpdir(), 'picturex-root-')), 'album')
        const db = createDatabase(root)
        const snapshot = createSnapshot(db, {
            albumId,
            deviceId: machineId,
            revision: 5,
            root,
        })

        db.handle.exec(`DELETE FROM asset_tags WHERE album_id = '${albumId}'`)
        db.handle.exec(`DELETE FROM assets WHERE album_id = '${albumId}'`)
        db.handle.exec(`DELETE FROM tags WHERE album_id = '${albumId}'`)

        const meta = loadSnapshot(db, snapshot.path, snapshot.sha256)

        expect(meta).toMatchObject({ albumId, revision: 5, maxAssetSeq: 3 })
        const assets = db
            .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ?')
            .get(albumId) as { total: number }
        const tags = db
            .prepare('SELECT COUNT(*) AS total FROM tags WHERE album_id = ?')
            .get(albumId) as { total: number }
        const links = db
            .prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE album_id = ?')
            .get(albumId) as { total: number }
        expect(assets.total).toBe(3)
        expect(tags.total).toBe(1)
        expect(links.total).toBe(2)
    })

    it('摘要不一致时拒绝回载', () => {
        const root = join(mkdtempSync(join(tmpdir(), 'picturex-root-')), 'album')
        const db = createDatabase(root)
        const snapshot = createSnapshot(db, { albumId, deviceId: machineId, revision: 1, root })

        expect(() => loadSnapshot(db, snapshot.path, 'deadbeef')).toThrow('SHA-256')
    })
})
