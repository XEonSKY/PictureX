import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAllAlbumDatabases,
    createAlbumPackage,
} from '../../../../../src/main/engine/data/album/index.ts'
import { openAlbumDatabase } from '../../../../../src/main/engine/data/album/album-db.ts'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import {
    isShardedStorageKey,
    mediaShardOf,
    migrateAlbumMediaShards,
    migrateAllOwnedMediaShards,
    shardedStorageKey,
} from '../../../../../src/main/engine/data/media/sharding.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    closeAllAlbumDatabases()
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建带 owned 相册的临时夹具。
 *
 * @returns 数据目录、相册根、相册数据目录
 */
function setup(): { dataDir: string; root: string; albumDataDir: string } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-sharding-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '分片迁移', id: albumId })
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at, kind, data_dir)
             VALUES (?, ?, '分片迁移', 2, 0, '{}', 'online', 1, 1, 'owned', ?)`,
        )
        .run(albumId, root, album.dataDir)
    return { dataDir: workDir, root, albumDataDir: album.dataDir }
}

/**
 * 登记一条资产行。
 *
 * @param db 应用数据库
 * @param seq 序号
 * @param storageKey 存储键
 * @returns 无
 */
function insertAsset(db: AppDatabase, seq: number, storageKey: string): void {
    const seqHex = seq.toString(16).padStart(8, '0')
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, added_at)
         VALUES (?, ?, ?, '7a3f91c2', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 3, 1)`,
    ).run(
        albumId,
        seq,
        seqHex,
        `7a3f91c2-${albumId}-${seqHex}`,
        storageKey,
        storageKey.split('/').pop() ?? storageKey,
    )
}

/**
 * 写入媒体文件（自动创建父目录）。
 *
 * @param path 文件绝对路径
 * @param content 文件内容
 * @returns 无
 */
function writeMedia(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
}

/**
 * 读取相册 index.db 中某资产的 storage_key。
 *
 * @param albumDataDir 相册数据目录
 * @param seq 资产序号
 * @returns 存储键
 */
function indexStorageKey(albumDataDir: string, seq: number): string | undefined {
    const db = new DatabaseSync(join(albumDataDir, 'index.db'), { readOnly: true })
    try {
        const row = db.prepare('SELECT storage_key FROM assets WHERE seq = ?').get(seq) as
            { storage_key: string } | undefined
        return row?.storage_key
    } finally {
        db.close()
    }
}

describe('媒体分片键规则', () => {
    it('分片取序号末两位，已分片的键保持不变', () => {
        expect(mediaShardOf('00000001')).toBe('01')
        expect(mediaShardOf('00000102')).toBe('02')
        expect(mediaShardOf('000000FF')).toBe('ff')
        expect(shardedStorageKey('0000002a', 'source.png')).toBe('media/2a/source.png')
        expect(shardedStorageKey('00000001', '0000/00000001.jpg')).toBe(
            'media/01/0000/00000001.jpg',
        )
        expect(shardedStorageKey('00000001', 'media/01/已有.jpg')).toBe('media/01/已有.jpg')
        expect(isShardedStorageKey('media/01/a.jpg')).toBe(true)
        expect(isShardedStorageKey('a.jpg')).toBe(false)
    })
})

describe('migrateAlbumMediaShards', () => {
    it('把平面/嵌套旧键搬到分片目录，同步两套库并写入完成标记', async () => {
        const { root, albumDataDir } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'photo.jpg')
        insertAsset(db, 0x102, 'nested/other.jpg')
        insertAsset(db, 3, 'gone.jpg')
        insertAsset(db, 4, 'media/04/ready.jpg')
        writeMedia(join(root, 'photo.jpg'), 'one')
        writeMedia(join(root, 'nested', 'other.jpg'), 'two')
        writeMedia(join(root, 'media', '04', 'ready.jpg'), 'four')
        // 先同步旧键到相册索引，模拟已有相册包。
        openAlbumDatabase(albumDataDir)

        const result = await migrateAlbumMediaShards(db, albumId, root)
        expect(result).toEqual({ moved: 2, missing: 1, updated: 3, skipped: false })
        expect(existsSync(join(root, 'photo.jpg'))).toBe(false)
        expect(existsSync(join(root, 'media', '01', 'photo.jpg'))).toBe(true)
        expect(existsSync(join(root, 'nested', 'other.jpg'))).toBe(false)
        expect(existsSync(join(root, 'media', '02', 'nested', 'other.jpg'))).toBe(true)
        const keys = db
            .prepare('SELECT seq, storage_key FROM assets WHERE album_id = ? ORDER BY seq')
            .all(albumId) as { seq: number; storage_key: string }[]
        expect(keys).toEqual([
            { seq: 1, storage_key: 'media/01/photo.jpg' },
            { seq: 3, storage_key: 'media/03/gone.jpg' },
            { seq: 4, storage_key: 'media/04/ready.jpg' },
            { seq: 0x102, storage_key: 'media/02/nested/other.jpg' },
        ])
        expect(indexStorageKey(albumDataDir, 1)).toBe('media/01/photo.jpg')
        expect(indexStorageKey(albumDataDir, 0x102)).toBe('media/02/nested/other.jpg')

        const again = await migrateAlbumMediaShards(db, albumId, root)
        expect(again.skipped).toBe(true)
    })

    it('崩溃恢复：文件已在新位置时只补数据库键，并始终同步全部索引行', async () => {
        const { root, albumDataDir } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'photo.jpg')
        // 模拟上次迁移：文件已搬到新位置，但 app.db 尚未改键、标记未写。
        writeMedia(join(root, 'media', '01', 'photo.jpg'), 'abc')
        // 另一条已在 app.db 改键但 index.db 仍是旧键（上次同步前崩溃）。
        insertAsset(db, 2, 'media/02/other.jpg')
        writeMedia(join(root, 'media', '02', 'other.jpg'), 'xyz')
        const indexDb = openAlbumDatabase(albumDataDir)
        indexDb
            .prepare(
                `INSERT OR REPLACE INTO assets (seq, seq_hex, origin_device, global_id, storage_key,
                    filename, ext, mime, kind, size, width, height, added_at)
                 VALUES (2, '00000002', '7a3f91c2', ?, 'legacy/old.jpg', 'old.jpg', 'jpg',
                    'image/jpeg', 'image', 3, 1, 1, 1)`,
            )
            .run(`7a3f91c2-${albumId}-00000002`)

        const result = await migrateAlbumMediaShards(db, albumId, root)
        expect(result).toMatchObject({ moved: 0, updated: 1, skipped: false })
        expect(indexStorageKey(albumDataDir, 1)).toBe('media/01/photo.jpg')
        expect(indexStorageKey(albumDataDir, 2)).toBe('media/02/other.jpg')
    })

    it('目标位置已有不同内容时失败且不写入错误的键或完成标记', async () => {
        const { root } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'photo.jpg')
        writeMedia(join(root, 'photo.jpg'), 'old-file')
        writeMedia(join(root, 'media', '01', 'photo.jpg'), 'different-content')
        await expect(migrateAlbumMediaShards(db, albumId, root)).rejects.toThrow(/不同内容/)
        const row = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { storage_key: string }
        expect(row.storage_key).toBe('photo.jpg')
        expect(
            db.prepare('SELECT value FROM kv WHERE key = ?').get(`media_shards_v1:${albumId}`),
        ).toBeUndefined()
    })

    it('只迁移普通相册，关联相册保持原路径', async () => {
        const { root } = setup()
        const db = database as AppDatabase
        db.prepare(
            `INSERT INTO albums (id, root_path, name, format_version, kind, data_dir)
             VALUES ('111122223333', ?, '关联', 1, 'linked', '')`,
        ).run(root)
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, added_at)
             VALUES ('111122223333', 1, '00000001', '7a3f91c2', '7a3f91c2-111122223333-00000001',
                'link/photo.jpg', 'photo.jpg', 'jpg', 'image/jpeg', 'image', 3, 1)`,
        ).run()
        const result = await migrateAllOwnedMediaShards(db)
        expect(result.albums).toBe(1)
        expect(
            (
                db
                    .prepare(
                        "SELECT storage_key FROM assets WHERE album_id = '111122223333' AND seq = 1",
                    )
                    .get() as { storage_key: string }
            ).storage_key,
        ).toBe('link/photo.jpg')
    })
})
