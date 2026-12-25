import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAllAlbumDatabases,
    createAlbumPackage,
} from '../../../../../src/main/data/album/index.ts'
import { openAlbumDatabase } from '../../../../../src/main/data/album/album-db.ts'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import {
    isShardedStorageKey,
    mediaShardOf,
    repairLinkedLegacyStorageKeys,
    restoreAlbumMediaLayout,
    restoreAllOwnedMediaLayouts,
    unshardStorageKey,
} from '../../../../../src/main/data/media/layout.ts'
import { auditAlbumOrphans } from '../../../../../src/main/data/media/orphan-audit.ts'
import { resolveAssetFile } from '../../../../../src/main/media-resolve.ts'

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
    workDir = mkdtempSync(join(tmpdir(), 'picturex-media-layout-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '扁平布局', id: albumId })
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at, kind, data_dir)
             VALUES (?, ?, '扁平布局', 2, 0, '{}', 'online', 1, 1, 'owned', ?)`,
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
        const row = db.prepare('SELECT storage_key FROM files WHERE file_id = ?').get(seq) as
            { storage_key: string } | undefined
        return row?.storage_key
    } finally {
        db.close()
    }
}

describe('旧分片键还原规则', () => {
    it('只剥离与序号末两位匹配的 media/<xx>/ 前缀，其余键原样返回', () => {
        expect(mediaShardOf('00000001')).toBe('01')
        expect(mediaShardOf('00000102')).toBe('02')
        expect(mediaShardOf('000000FF')).toBe('ff')
        expect(unshardStorageKey('0000002a', 'media/2a/source.png')).toBe('source.png')
        expect(unshardStorageKey('00000001', 'media/01/0000/00000001.jpg')).toBe(
            '0000/00000001.jpg',
        )
        expect(unshardStorageKey('00000001', 'media\\01\\nested\\a.jpg')).toBe('nested/a.jpg')
        // 分片目录与序号不匹配：视为用户自己的目录，保持不动。
        expect(unshardStorageKey('00000001', 'media/0f/keep.jpg')).toBe('media/0f/keep.jpg')
        expect(unshardStorageKey('00000001', 'photo.jpg')).toBe('photo.jpg')
        expect(isShardedStorageKey('00000001', 'media/01/a.jpg')).toBe(true)
        expect(isShardedStorageKey('00000001', 'a.jpg')).toBe(false)
    })
})

describe('restoreAlbumMediaLayout', () => {
    it('把分片键搬回相册根扁平位置，同步两套库并清理空分片目录', async () => {
        const { root, albumDataDir } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'media/01/photo.jpg')
        insertAsset(db, 0x102, 'media/02/nested/other.jpg')
        insertAsset(db, 3, 'media/03/gone.jpg')
        insertAsset(db, 4, 'media/04/ready.jpg')
        writeMedia(join(root, 'media', '01', 'photo.jpg'), 'one')
        writeMedia(join(root, 'media', '02', 'nested', 'other.jpg'), 'two')
        writeMedia(join(root, 'media', '04', 'ready.jpg'), 'four')
        openAlbumDatabase(albumDataDir)

        const result = await restoreAlbumMediaLayout(db, albumId, root)
        expect(result).toEqual({ moved: 3, missing: 1, updated: 4, skipped: false })
        expect(existsSync(join(root, 'photo.jpg'))).toBe(true)
        expect(existsSync(join(root, 'nested', 'other.jpg'))).toBe(true)
        expect(existsSync(join(root, 'ready.jpg'))).toBe(true)
        expect(existsSync(join(root, 'media'))).toBe(false)
        const keys = db
            .prepare('SELECT seq, storage_key FROM assets WHERE album_id = ? ORDER BY seq')
            .all(albumId) as { seq: number; storage_key: string }[]
        expect(keys).toEqual([
            { seq: 1, storage_key: 'photo.jpg' },
            { seq: 3, storage_key: 'gone.jpg' },
            { seq: 4, storage_key: 'ready.jpg' },
            { seq: 0x102, storage_key: 'nested/other.jpg' },
        ])
        expect(indexStorageKey(albumDataDir, 1)).toBe('photo.jpg')
        expect(indexStorageKey(albumDataDir, 0x102)).toBe('nested/other.jpg')

        const again = await restoreAlbumMediaLayout(db, albumId, root)
        expect(again.skipped).toBe(true)
    })

    it('崩溃恢复：文件已在相册根时只补数据库键，并同步全部索引行', async () => {
        const { root, albumDataDir } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'media/01/photo.jpg')
        // 模拟上次恢复：文件已搬回相册根，但 app.db 尚未改键。
        writeMedia(join(root, 'photo.jpg'), 'abc')
        insertAsset(db, 2, 'media/02/other.jpg')
        writeMedia(join(root, 'media', '02', 'other.jpg'), 'xyz')
        const indexDb = openAlbumDatabase(albumDataDir)
        indexDb
            .prepare(
                `INSERT OR REPLACE INTO files (file_id, storage_key, filename, mime, kind, size, added_at)
                 VALUES (2, 'legacy/old.jpg', 'old.jpg', 'image/jpeg', 'image', 3, 1)`,
            )
            .run()

        const result = await restoreAlbumMediaLayout(db, albumId, root)
        expect(result).toMatchObject({ moved: 1, missing: 0, updated: 2, skipped: false })
        expect(indexStorageKey(albumDataDir, 1)).toBe('photo.jpg')
        expect(indexStorageKey(albumDataDir, 2)).toBe('other.jpg')
        expect(existsSync(join(root, 'media'))).toBe(false)
    })

    it('相册根已有不同内容时失败且不改写错误的键', async () => {
        const { root } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'media/01/photo.jpg')
        writeMedia(join(root, 'media', '01', 'photo.jpg'), 'old-file')
        writeMedia(join(root, 'photo.jpg'), 'different-content')
        await expect(restoreAlbumMediaLayout(db, albumId, root)).rejects.toThrow(/不同内容/)
        const row = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ? AND seq = 1')
            .get(albumId) as { storage_key: string }
        expect(row.storage_key).toBe('media/01/photo.jpg')
        // 冲突文件两边都保留，不能删掉任何一边。
        expect(existsSync(join(root, 'photo.jpg'))).toBe(true)
        expect(existsSync(join(root, 'media', '01', 'photo.jpg'))).toBe(true)
    })

    it('只处理普通相册，关联相册保持原路径', async () => {
        const { root } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'media/01/owned.jpg')
        writeMedia(join(root, 'media', '01', 'owned.jpg'), 'owned')
        db.prepare(
            `INSERT INTO albums (id, root_path, name, format_version, kind, data_dir)
             VALUES ('111122223333', ?, '关联', 1, 'linked', '')`,
        ).run(root)
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, added_at)
             VALUES ('111122223333', 1, '00000001', '7a3f91c2', '7a3f91c2-111122223333-00000001',
                'media/01/linked.jpg', 'linked.jpg', 'jpg', 'image/jpeg', 'image', 3, 1)`,
        ).run()
        writeMedia(join(root, 'media', '01', 'linked.jpg'), 'linked')

        const result = await restoreAllOwnedMediaLayouts(db)
        expect(result).toEqual({ albums: 1, moved: 1, missing: 0, updated: 1 })
        expect(
            (
                db
                    .prepare(
                        "SELECT storage_key FROM assets WHERE album_id = '111122223333' AND seq = 1",
                    )
                    .get() as { storage_key: string }
            ).storage_key,
        ).toBe('media/01/linked.jpg')
    })
})

describe('auditAlbumOrphans', () => {
    it('不把同级 .px 增强目录里的文件当成孤儿媒体', async () => {
        const { root, dataDir } = setup()
        const db = database as AppDatabase
        insertAsset(db, 1, 'photo.jpg')
        writeMedia(join(root, 'photo.jpg'), 'one')
        writeMedia(join(root, '.px', 'index.db'), 'db')
        writeMedia(join(dataDir, '.px', 'backup', 'state', 'sequence.json'), '{}')

        const result = await auditAlbumOrphans(db, albumId, root)
        expect(result).not.toBeNull()
        expect(result?.scanned).toBe(1)
        expect(result?.orphanCount).toBe(0)
    })
})

describe('repairLinkedLegacyStorageKeys', () => {
    it('把关联相册遗留的分片键改为目录根已存在的扁平键，不移动任何文件', async () => {
        const { root } = setup()
        const db = database as AppDatabase
        db.prepare("UPDATE albums SET kind = 'linked' WHERE id = ?").run(albumId)
        insertAsset(db, 1, 'media/01/photo.jpg')
        insertAsset(db, 0x102, 'media/02/other.jpg')
        insertAsset(db, 3, 'media/03/only-sharded.jpg')
        writeMedia(join(root, 'photo.jpg'), 'one')
        writeMedia(join(root, 'other.jpg'), 'two')
        writeMedia(join(root, 'media', '03', 'only-sharded.jpg'), 'three')

        // 修复前解析仍能按扁平文件兜底，旧分片文件的关联记录保持原路径。
        expect(resolveAssetFile(root, 'linked', 'media/01/photo.jpg', '00000001').path).toBe(
            join(root, 'photo.jpg'),
        )
        expect(resolveAssetFile(root, 'linked', 'media/03/only-sharded.jpg', '00000003').path).toBe(
            join(root, 'media', '03', 'only-sharded.jpg'),
        )

        await expect(repairLinkedLegacyStorageKeys(db)).resolves.toEqual({ albums: 1, updated: 2 })
        expect(
            db
                .prepare('SELECT seq, storage_key FROM assets WHERE album_id = ? ORDER BY seq')
                .all(albumId),
        ).toEqual([
            { seq: 1, storage_key: 'photo.jpg' },
            { seq: 3, storage_key: 'media/03/only-sharded.jpg' },
            { seq: 0x102, storage_key: 'other.jpg' },
        ])
        expect(existsSync(join(root, 'media', '03', 'only-sharded.jpg'))).toBe(true)
        expect(existsSync(join(root, 'photo.jpg'))).toBe(true)
        // 幂等：再次修复不再改行。
        await expect(repairLinkedLegacyStorageKeys(db)).resolves.toEqual({ albums: 0, updated: 0 })
    })
})
