import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../../src/renderer/contracts'
import {
    closeAlbumDatabase,
    createAlbumPackage,
    type AlbumPackage,
} from '../../../../../src/main/data/album/index.ts'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { formatSeq } from '../../../../../src/main/data/id/index.ts'
import {
    albumTrashDir,
    albumTrashFileName,
    deleteAssets,
    purgeAlbumTrash,
    restoreAssets,
} from '../../../../../src/main/data/media/trash.ts'

/** 测试用创建来源设备 ID。 */
const deviceId = '7a3f91c2'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建临时相册并登记到数据库。
 *
 * @returns 相册包与数据库
 */
function setupAlbum(): { album: AlbumPackage; db: AppDatabase } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-trash-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '回收站' })
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '回收站', 2, 0, '{}', 'online', 1, 1)`,
    ).run(album.manifest.id, root)
    return { album, db }
}

/**
 * 写入媒体文件并登记资产、标签、缩略图与 LQIP 行。
 *
 * @param album 相册包
 * @param db 数据库
 * @param seq 资产序号
 * @param deletedAt 删除时间，非空表示已删除
 * @param storageKey 自定义存储键，缺省按分区生成
 * @returns 存储键
 */
function addAsset(
    album: AlbumPackage,
    db: AppDatabase,
    seq: number,
    deletedAt: number | null = null,
    storageKey?: string,
): string {
    const seqHex = formatSeq(seq)
    const key = storageKey ?? `${seqHex.slice(0, 4)}/${seqHex}.jpg`
    if (storageKey === undefined) {
        const path = join(album.mediaRootPath, key)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, `asset-${String(seq)}`)
    }
    const albumId = album.manifest.id
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, added_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 10, 1000, ?)`,
    ).run(
        albumId,
        seq,
        seqHex,
        deviceId,
        `${deviceId}-${albumId}-${seqHex}`,
        key,
        `${seqHex}.jpg`,
        deletedAt,
    )
    db.prepare(
        'INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, 1)',
    ).run(albumId, seq, 'tag-1')
    db.prepare(
        `INSERT INTO thumbs.thumb_index (album_id, asset_seq, size, state, updated_at)
         VALUES (?, ?, 256, 'ready', 1)`,
    ).run(albumId, seq)
    return key
}

/**
 * 统计指定资产在表中的行数。
 *
 * @param db 数据库
 * @param table 表名
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 行数
 */
function countRows(db: AppDatabase, table: string, albumId: string, seq: number): number {
    const row = db
        .prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE album_id = ? AND asset_seq = ?`)
        .get(albumId, seq) as { total: number }
    return row.total
}

describe('回收站移动', () => {
    it('软删把媒体移入 trash，恢复后移回原位', async () => {
        const { album, db } = setupAlbum()
        const key = addAsset(album, db, 1)
        const mediaPath = join(album.mediaRootPath, key)
        const trashPath = join(albumTrashDir(album.dataDir), albumTrashFileName(1, key))

        const deleted = await deleteAssets({ database: db, albumId: album.manifest.id, seqs: [1] })
        expect(deleted).toEqual({ deleted: 1, moved: 1, seqs: [1] })
        expect(existsSync(mediaPath)).toBe(false)
        expect(existsSync(trashPath)).toBe(true)
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
            .get(album.manifest.id) as { deleted_at: number }
        expect(row.deleted_at).toBeGreaterThan(0)

        const restored = await restoreAssets({
            database: db,
            albumId: album.manifest.id,
            seqs: [1],
        })
        expect(restored).toEqual({ restored: 1, moved: 1, seqs: [1], failed: [] })
        expect(existsSync(mediaPath)).toBe(true)
        expect(existsSync(trashPath)).toBe(false)
        expect(
            (
                db
                    .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 1')
                    .get(album.manifest.id) as { deleted_at: number | null }
            ).deleted_at,
        ).toBeNull()
    })

    it('先提交删除记录、再移动文件：移动失败时文件留在原位仍可恢复', async () => {
        const { album, db } = setupAlbum()
        const key = addAsset(album, db, 2)
        const mediaPath = join(album.mediaRootPath, key)
        const trashPath = join(albumTrashDir(album.dataDir), albumTrashFileName(2, key))
        // 用同名目录占住回收站目标，让移动必然失败（rename 到非空目录）。
        mkdirSync(trashPath, { recursive: true })
        writeFileSync(join(trashPath, 'occupied'), 'x')

        const deleted = await deleteAssets({ database: db, albumId: album.manifest.id, seqs: [2] })
        // 删除记录已提交，但文件因为回收站目标被占用而留在原位。
        expect(deleted.deleted).toBe(1)
        expect(deleted.moved).toBe(0)
        expect(existsSync(mediaPath)).toBe(true)
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 2')
            .get(album.manifest.id) as { deleted_at: number | null }
        expect(row.deleted_at).toBeGreaterThan(0)

        rmSync(trashPath, { recursive: true, force: true })
        // 恢复必须能从原位找回这条记录，而不是把状态改回来却留下孤儿文件。
        const restored = await restoreAssets({
            database: db,
            albumId: album.manifest.id,
            seqs: [2],
        })
        expect(restored.restored).toBe(1)
        expect(existsSync(mediaPath)).toBe(true)
        expect(
            (
                db
                    .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 2')
                    .get(album.manifest.id) as { deleted_at: number | null }
            ).deleted_at,
        ).toBeNull()
    })

    it('恢复时目标位置被占用则追加下划线后缀', async () => {
        const { album, db } = setupAlbum()
        const key = addAsset(album, db, 1)
        await deleteAssets({ database: db, albumId: album.manifest.id, seqs: [1] })
        const mediaPath = join(album.mediaRootPath, key)
        writeFileSync(mediaPath, 'occupied')

        const restored = await restoreAssets({
            database: db,
            albumId: album.manifest.id,
            seqs: [1],
        })
        expect(restored).toEqual({ restored: 1, moved: 1, seqs: [1], failed: [] })
        expect(existsSync(mediaPath)).toBe(true)
        expect(existsSync(join(album.mediaRootPath, key.replace('.jpg', '_1.jpg')))).toBe(true)
        // 文件改到了带后缀的位置，记录里的存储键必须跟着走，否则缩略图与导出全部指错文件。
        const row = db
            .prepare('SELECT storage_key, filename FROM assets WHERE album_id = ? AND seq = 1')
            .get(album.manifest.id) as { storage_key: string; filename: string }
        expect(row.storage_key).toBe(key.replace('.jpg', '_1.jpg'))
        expect(row.filename).toBe(key.replace('.jpg', '_1.jpg').split('/').pop())
    })

    it('文件移回失败时保持删除状态并返回失败原因', async () => {
        const { album, db } = setupAlbum()
        const key = addAsset(album, db, 5, 2000, 'blocker/file.jpg')
        // 目标目录位置被同名文件占住，mkdir 必然失败。
        writeFileSync(join(album.mediaRootPath, 'blocker'), 'occupied')
        const trashPath = join(albumTrashDir(album.dataDir), albumTrashFileName(5, key))
        mkdirSync(albumTrashDir(album.dataDir), { recursive: true })
        writeFileSync(trashPath, 'asset-5')

        const restored = await restoreAssets({
            database: db,
            albumId: album.manifest.id,
            seqs: [5],
        })
        expect(restored.restored).toBe(0)
        expect(restored.moved).toBe(0)
        expect(restored.seqs).toEqual([])
        expect(restored.failed).toHaveLength(1)
        expect(restored.failed[0]?.seq).toBe(5)
        expect(restored.failed[0]?.reason.length).toBeGreaterThan(0)
        expect(existsSync(trashPath)).toBe(true)
        const row = db
            .prepare('SELECT deleted_at FROM assets WHERE album_id = ? AND seq = 5')
            .get(album.manifest.id) as { deleted_at: number | null }
        expect(row.deleted_at).toBe(2000)
    })

    it('彻底删除单个回收站条目时清理文件与关联行', async () => {
        const { album, db } = setupAlbum()
        const key = addAsset(album, db, 1)
        await deleteAssets({ database: db, albumId: album.manifest.id, seqs: [1] })
        const trashPath = join(albumTrashDir(album.dataDir), albumTrashFileName(1, key))
        expect(existsSync(trashPath)).toBe(true)

        const result = await purgeAlbumTrash({
            database: db,
            albumId: album.manifest.id,
            seqs: [1],
        })
        expect(result.removed).toBe(1)
        expect(existsSync(trashPath)).toBe(false)
        expect(countRows(db, 'asset_tags', album.manifest.id, 1)).toBe(0)
        expect(countRows(db, 'thumbs.thumb_index', album.manifest.id, 1)).toBe(0)
    })
})

describe('关联相册回收站', () => {
    it('批量删除只解绑登记，清空回收站不动用户源文件', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-trash-linked-'))
        const mediaRoot = join(workDir, 'media')
        mkdirSync(mediaRoot, { recursive: true })
        const db = openAppDatabase(join(workDir, 'app.db'))
        database = db
        const albumId = 'a1b2c3d4e5f6'
        const dataDir = join(workDir, 'data', 'link', albumId)
        mkdirSync(dataDir, { recursive: true })
        db.prepare(
            `INSERT INTO albums (id, root_path, name, format_version, kind, data_dir)
             VALUES (?, ?, '关联', 0, 'linked', ?)`,
        ).run(albumId, mediaRoot, dataDir)
        const keys = ['aaaa1111.jpg', 'bbbb2222.jpg']
        keys.forEach((key, index) => {
            writeFileSync(join(mediaRoot, key), `linked-${String(index)}`)
            const seq = index + 1
            const hex = formatSeq(seq)
            db.prepare(
                `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                    filename, ext, mime, kind, size, added_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 6, 1)`,
            ).run(albumId, seq, hex, deviceId, `${deviceId}-${albumId}-${hex}`, key, key)
        })

        const deleted = await deleteAssets({ database: db, albumId, seqs: [1, 2] })
        expect(deleted.deleted).toBe(2)
        // 关联相册不做软删除：记录直接解绑，源文件一个字节都不能动。
        expect(
            (
                db
                    .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ?')
                    .get(albumId) as { total: number }
            ).total,
        ).toBe(0)
        for (const key of keys) {
            expect(existsSync(join(mediaRoot, key))).toBe(true)
        }

        const purged = await purgeAlbumTrash({ database: db, albumId })
        expect(purged).toEqual({ removed: 0, reclaimedBytes: 0, seqs: [] })
        for (const key of keys) {
            expect(existsSync(join(mediaRoot, key))).toBe(true)
        }
        // 同步相册库时会缓存长连接；测试目录要在用例结束前显式关闭，否则 Windows 上删不掉文件。
        closeAlbumDatabase(dataDir)
    })
})

describe('回收站物理清理', () => {
    it('删除已删除资产的文件与关联行并保留未删除资产', async () => {
        const { album, db } = setupAlbum()
        const keptKey = addAsset(album, db, 1)
        const purgedKey = addAsset(album, db, 2, 2000)
        const keptPath = join(album.mediaRootPath, keptKey)
        const purgedPath = join(album.mediaRootPath, purgedKey)

        const result = await purgeAlbumTrash({ database: db, albumId: album.manifest.id })

        expect(result).toEqual({ removed: 1, reclaimedBytes: 0, seqs: [2] })
        expect(existsSync(keptPath)).toBe(true)
        expect(existsSync(purgedPath)).toBe(false)
        const albums = album.manifest.id
        expect(
            db
                .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ? AND seq = 2')
                .get(albums),
        ).toEqual({ total: 0 })
        expect(
            db
                .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ? AND seq = 1')
                .get(albums),
        ).toEqual({ total: 1 })
        for (const table of ['asset_tags', 'thumbs.thumb_index']) {
            expect(countRows(db, table, albums, 2)).toBe(0)
            expect(countRows(db, table, albums, 1)).toBe(1)
        }
    })

    it('清空回收站不再重复扣减标签计数', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        addAsset(album, db, 1)
        addAsset(album, db, 2)
        const tagCount = (): number =>
            (
                db.prepare('SELECT assets FROM tag_counts WHERE tag_id = ?').get('tag-1') as
                    { assets: number } | undefined
            )?.assets ?? 0
        expect(tagCount()).toBe(2)

        // 走真实的软删路径：触发器把计数从 2 扣到 1。
        db.prepare('UPDATE assets SET deleted_at = 2000 WHERE album_id = ? AND seq = 2').run(
            albumId,
        )
        expect(tagCount()).toBe(1)

        await purgeAlbumTrash({ database: db, albumId })

        // 物理清理已扣过的那条不应再扣一次，否则计数会永久偏小。
        expect(tagCount()).toBe(1)
    })

    it('按 seqs 过滤只清理指定资产', async () => {
        const { album, db } = setupAlbum()
        addAsset(album, db, 2, 2000)
        const otherKey = addAsset(album, db, 3, 2000)

        const result = await purgeAlbumTrash({
            database: db,
            albumId: album.manifest.id,
            seqs: [2],
        })

        expect(result).toEqual({ removed: 1, reclaimedBytes: 0, seqs: [2] })
        expect(existsSync(join(album.mediaRootPath, otherKey))).toBe(true)
        expect(
            db
                .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ? AND seq = 3')
                .get(album.manifest.id),
        ).toEqual({ total: 1 })
    })

    it('越界存储键只清理数据库行不删除外部文件', async () => {
        const { album, db } = setupAlbum()
        const escaped = join(workDir!, 'escape.jpg')
        writeFileSync(escaped, 'outside')
        addAsset(album, db, 4, 2000, '../../escape.jpg')

        const result = await purgeAlbumTrash({ database: db, albumId: album.manifest.id })

        expect(result).toEqual({ removed: 1, reclaimedBytes: 0, seqs: [4] })
        expect(existsSync(escaped)).toBe(true)
        expect(
            db
                .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ? AND seq = 4')
                .get(album.manifest.id),
        ).toEqual({ total: 0 })
    })

    it('相册不存在时抛出 NOT_FOUND', async () => {
        const { db } = setupAlbum()
        await expect(
            purgeAlbumTrash({ database: db, albumId: 'ffffffffffff' }),
        ).rejects.toBeInstanceOf(AppError)
    })
})
