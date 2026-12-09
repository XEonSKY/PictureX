import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '@picturex/contracts'
import sharp from 'sharp'
import { createAlbumPackage, type AlbumPackage } from '../../src/album/index.ts'
import { openAppDatabase, type AppDatabase } from '../../src/database/index.ts'
import { formatSeq } from '../../src/id/index.ts'
import { rewriteAsset } from '../../src/media/asset-write.ts'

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
 * 创建临时相册包并登记到数据库。
 *
 * @returns 相册包与数据库
 */
function setupAlbum(): { album: AlbumPackage; db: AppDatabase } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-rewrite-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '覆盖保存' })
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '覆盖保存', 2, 0, '{}', 'online', 1, 1)`,
    ).run(album.manifest.id, root)
    return { album, db }
}

/**
 * 生成指定尺寸的 PNG 字节。
 *
 * @param width 宽
 * @param height 高
 * @param color 背景色
 * @returns PNG 字节
 */
async function pngBytes(width: number, height: number, color: string): Promise<Buffer> {
    return sharp({ create: { width, height, channels: 3, background: color } })
        .png()
        .toBuffer()
}

/**
 * 把字节包装成 data URL。
 *
 * @param data 图片字节
 * @returns data URL
 */
function toDataUrl(data: Buffer): string {
    return `data:image/png;base64,${data.toString('base64')}`
}

/**
 * 写入媒体文件并登记资产行与旧缩略图、LQIP 行。
 *
 * @param album 相册包
 * @param db 数据库
 * @param seq 资产序号
 * @param ext 扩展名，不含点
 * @param data 文件字节
 * @returns 存储键
 */
async function addAsset(
    album: AlbumPackage,
    db: AppDatabase,
    seq: number,
    ext: string,
    data: Buffer,
): Promise<string> {
    const seqHex = formatSeq(seq)
    const key = `${seqHex.slice(0, 4)}/${seqHex}.${ext}`
    const path = join(album.mediaRootPath, key)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    const albumId = album.manifest.id
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'image', ?, 1, 1, ?, 1000, 1000)`,
    ).run(
        albumId,
        seq,
        seqHex,
        deviceId,
        `${deviceId}-${albumId}-${seqHex}`,
        key,
        `${seqHex}.${ext}`,
        ext,
        `image/${ext === 'jpg' ? 'jpeg' : ext}`,
        data.length,
        'old-hash',
    )
    db.prepare(
        `INSERT INTO thumbs.thumb_index (album_id, asset_seq, size, state, updated_at)
         VALUES (?, ?, 256, 'ready', 1)`,
    ).run(albumId, seq)
    db.prepare(
        `INSERT INTO asset_lqip (album_id, asset_seq, hash, color, width, height, updated_at)
         VALUES (?, ?, 'old', '#000000', 1, 1, 1)`,
    ).run(albumId, seq)
    return key
}

/**
 * 读取资产行的覆盖相关列。
 *
 * @param db 数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 资产行
 */
function readRow(
    db: AppDatabase,
    albumId: string,
    seq: number,
): Record<string, number | string | null> {
    return db
        .prepare(
            `SELECT storage_key, filename, ext, mime, size, width, height, sha256
             FROM assets WHERE album_id = ? AND seq = ?`,
        )
        .get(albumId, seq) as Record<string, number | string | null>
}

describe('覆盖保存图片', () => {
    it('用新 PNG 覆盖后尺寸、大小、哈希与文件名同步更新', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        const key = await addAsset(album, db, 1, 'png', await pngBytes(40, 30, '#ff0000'))
        const next = await pngBytes(120, 90, '#00ff00')

        const result = await rewriteAsset({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            seq: 1,
            dataUrl: toDataUrl(next),
        })

        const row = readRow(db, albumId, 1)
        expect(row.width).toBe(120)
        expect(row.height).toBe(90)
        expect(row.size).toBe(result.size)
        expect(row.sha256).toBe(
            createHash('sha256')
                .update(readFileSync(join(album.mediaRootPath, key)))
                .digest('hex'),
        )
        expect(row.sha256).not.toBe('old-hash')
        expect(row.storage_key).toBe(key)
        expect(row.ext).toBe('png')
        expect(row.filename).toBe('00000001.png')
    })

    it('未识别扩展名改为 PNG 落盘并删除旧文件', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        const oldKey = await addAsset(album, db, 3, 'bmp', await pngBytes(20, 20, '#0000ff'))

        const result = await rewriteAsset({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            seq: 3,
            dataUrl: toDataUrl(await pngBytes(30, 30, '#00ffff')),
        })

        const row = readRow(db, albumId, 3)
        expect(result.ext).toBe('png')
        expect(row.ext).toBe('png')
        expect(row.mime).toBe('image/png')
        expect(String(row.storage_key).endsWith('.png')).toBe(true)
        expect(row.filename).toBe('00000003.png')
        expect(existsSync(join(album.mediaRootPath, oldKey))).toBe(false)
        expect(existsSync(join(album.mediaRootPath, String(row.storage_key)))).toBe(true)
    })

    it('覆盖后重建缩略图索引并丢弃旧 LQIP', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        await addAsset(album, db, 2, 'png', await pngBytes(50, 50, '#123456'))

        await rewriteAsset({
            database: db,
            dataDir: join(workDir as string, 'data'),
            albumId,
            seq: 2,
            dataUrl: toDataUrl(await pngBytes(64, 48, '#654321')),
        })

        const thumb = db
            .prepare(
                "SELECT COUNT(*) AS total FROM thumbs.thumb_index WHERE album_id = ? AND asset_seq = 2 AND size = 256 AND state = 'ready'",
            )
            .get(albumId) as { total: number }
        expect(thumb.total).toBe(1)
        const lqip = db
            .prepare('SELECT hash FROM asset_lqip WHERE album_id = ? AND asset_seq = 2')
            .get(albumId) as { hash: string } | undefined
        expect(lqip?.hash).not.toBe('old')
    })

    it('非法 dataUrl 报 BAD_REQUEST', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        await addAsset(album, db, 1, 'png', await pngBytes(10, 10, '#ffffff'))

        await expect(
            rewriteAsset({
                database: db,
                dataDir: join(workDir as string, 'data'),
                albumId,
                seq: 1,
                dataUrl: 'data:image/png;base64,%%%notbase64%%%',
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        await expect(
            rewriteAsset({
                database: db,
                dataDir: join(workDir as string, 'data'),
                albumId,
                seq: 1,
                dataUrl: 'https://example.com/a.png',
            }),
        ).rejects.toBeInstanceOf(AppError)
    })

    it('解码后超过上限报 BAD_REQUEST', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        await addAsset(album, db, 1, 'png', await pngBytes(10, 10, '#ffffff'))

        const oversized = `data:image/png;base64,${Buffer.alloc(4096).toString('base64')}`
        await expect(
            rewriteAsset({
                database: db,
                dataDir: join(workDir as string, 'data'),
                albumId,
                seq: 1,
                dataUrl: oversized,
                limitBytes: 2048,
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('视频资产与关联相册不允许覆盖保存', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        await addAsset(album, db, 1, 'png', await pngBytes(10, 10, '#ffffff'))
        db.prepare("UPDATE assets SET kind = 'video' WHERE album_id = ? AND seq = 1").run(albumId)
        await expect(
            rewriteAsset({
                database: db,
                dataDir: join(workDir as string, 'data'),
                albumId,
                seq: 1,
                dataUrl: toDataUrl(await pngBytes(10, 10, '#ffffff')),
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

        const linkedDir = join(workDir as string, 'linked')
        mkdirSync(linkedDir, { recursive: true })
        const linkedId = 'a1b2c3d4e5f6'
        db.prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at, kind)
             VALUES (?, ?, '关联', 2, 0, '{}', 'online', 1, 1, 'linked')`,
        ).run(linkedId, linkedDir)
        writeFileSync(join(linkedDir, 'user.png'), await pngBytes(10, 10, '#abcdef'))
        const linkedSeqHex = formatSeq(1)
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, 1, ?, ?, ?, 'user.png', 'user.png', 'png', 'image/png', 'image', 10, 1, 1, 1, 1)`,
        ).run(linkedId, linkedSeqHex, deviceId, `${deviceId}-${linkedId}-${linkedSeqHex}`)
        await expect(
            rewriteAsset({
                database: db,
                dataDir: join(workDir as string, 'data'),
                albumId: linkedId,
                seq: 1,
                dataUrl: toDataUrl(await pngBytes(10, 10, '#ffffff')),
            }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
    })

    it('资产不存在或已删除报 NOT_FOUND', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        await addAsset(album, db, 1, 'png', await pngBytes(10, 10, '#ffffff'))
        db.prepare('UPDATE assets SET deleted_at = 1 WHERE album_id = ? AND seq = 1').run(albumId)

        await expect(
            rewriteAsset({
                database: db,
                dataDir: join(workDir as string, 'data'),
                albumId,
                seq: 1,
                dataUrl: toDataUrl(await pngBytes(10, 10, '#ffffff')),
            }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    })
})
