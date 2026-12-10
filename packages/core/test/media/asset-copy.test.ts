import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as analyzeModule from '../../src/media/analyze.ts'
import sharp from 'sharp'
import {
    closeAllAlbumDatabases,
    createAlbumPackage,
    type AlbumPackage,
} from '../../src/album/index.ts'
import { openAppDatabase, type AppDatabase } from '../../src/database/index.ts'
import { formatSeq } from '../../src/id/index.ts'
import { on } from '../../src/hooks/index.ts'
import { copyAssetToAlbum } from '../../src/media/asset-write.ts'

/** 测试用创建来源设备 ID。 */
const deviceId = '7a3f91c2'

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
 * 创建临时相册包并登记到数据库。
 *
 * @param name 相册名
 * @param kind 相册形态
 * @param rootOverride 关联相册使用的源目录
 * @returns 相册包与数据库
 */
function setupAlbum(
    name: string,
    kind: 'package' | 'linked' = 'package',
    rootOverride?: string,
): { album: AlbumPackage; db: AppDatabase } {
    if (!workDir) {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-copy-'))
    }
    const root = rootOverride ?? join(workDir, name)
    const album =
        kind === 'linked'
            ? ({
                  root,
                  manifest: { id: name.length === 12 ? name : 'ffffffffffff', mediaRoot: 'media' },
                  mediaRootPath: root,
              } as unknown as AlbumPackage)
            : createAlbumPackage(root, { name })
    const db = database ?? openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at, kind)
         VALUES (?, ?, ?, 2, 0, '{}', 'online', 1, 1, ?)`,
    ).run(album.manifest.id, root, name, kind)
    return { album, db }
}

/**
 * 生成测试 PNG 字节。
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
 * 写入媒体文件并登记资产行。
 *
 * @param album 相册包
 * @param db 数据库
 * @param seq 资产序号
 * @param data 文件字节
 * @param kind 媒体类型
 * @returns 存储键
 */
function addAsset(
    album: AlbumPackage,
    db: AppDatabase,
    seq: number,
    data: Buffer,
    kind: 'image' | 'video' = 'image',
): string {
    const seqHex = formatSeq(seq)
    const key = `${seqHex.slice(0, 4)}/${seqHex}.png`
    const path = join(album.mediaRootPath, key)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    const albumId = album.manifest.id
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'png', 'image/png', ?, ?, 128, 96, 'sha-1', 5000, 6000, '{"camera":"X"}')`,
    ).run(
        albumId,
        seq,
        seqHex,
        deviceId,
        `${deviceId}-${albumId}-${seqHex}`,
        key,
        `作品-${seqHex}.png`,
        kind,
        data.length,
    )
    return key
}

describe('另存到其它相册', () => {
    it('在目标相册登记新资产且文件字节一致', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        const data = await pngBytes(32, 24, '#ff8800')
        const key = addAsset(source.album, source.db, 1, data)

        const copied = await copyAssetToAlbum({
            database: source.db,
            dataDir: join(workDir as string, 'data'),
            albumId: source.album.manifest.id,
            seq: 1,
            targetAlbumId: target.album.manifest.id,
            deviceId,
        })

        expect(copied.seq).toBe(1)
        expect(copied.analyzed).toBe(true)
        const row = source.db
            .prepare(
                'SELECT storage_key, sha256, size, filename FROM assets WHERE album_id = ? AND seq = ?',
            )
            .get(target.album.manifest.id, copied.seq) as {
            storage_key: string
            sha256: string
            size: number
            filename: string
        }
        expect(row.sha256).toBe('sha-1')
        expect(row.size).toBe(data.length)
        expect(row.filename).toBe('作品-00000001.png')
        expect(row.storage_key).toBe(copied.storageKey)
        const copiedBytes = readFileSync(join(target.album.mediaRootPath, row.storage_key))
        expect(copiedBytes.equals(readFileSync(join(source.album.mediaRootPath, key)))).toBe(true)
    })

    it('目标相册多出一个资产并分配新序号', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(target.album, target.db, 1, await pngBytes(8, 8, '#000000'))
        addAsset(source.album, source.db, 1, await pngBytes(16, 16, '#ffffff'))

        const copied = await copyAssetToAlbum({
            database: source.db,
            dataDir: join(workDir as string, 'data'),
            albumId: source.album.manifest.id,
            seq: 1,
            targetAlbumId: target.album.manifest.id,
            deviceId,
        })

        expect(copied.seq).toBe(2)
        const count = source.db
            .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ?')
            .get(target.album.manifest.id) as { total: number }
        expect(count.total).toBe(2)
    })

    it('复制标签关联与相册标签缓存', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(source.album, source.db, 1, await pngBytes(12, 12, '#112233'))
        source.db
            .prepare(
                `INSERT INTO global_tags (id, name, name_key, display_name, display_names, origin,
                    color, created_at, updated_at)
                 VALUES ('tag-a', 'TagA', 'taga', 'TagA', '{}', 'local', NULL, 1, 1)`,
            )
            .run()
        source.db
            .prepare(
                'INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, 1, ?, 1)',
            )
            .run(source.album.manifest.id, 'tag-a')

        const copied = await copyAssetToAlbum({
            database: source.db,
            dataDir: join(workDir as string, 'data'),
            albumId: source.album.manifest.id,
            seq: 1,
            targetAlbumId: target.album.manifest.id,
            deviceId,
        })

        const link = source.db
            .prepare('SELECT tag_id FROM asset_tags WHERE album_id = ? AND asset_seq = ?')
            .all(target.album.manifest.id, copied.seq) as { tag_id: string }[]
        expect(link.map((row) => row.tag_id)).toEqual(['tag-a'])
        const cache = source.db
            .prepare('SELECT asset_count FROM tags WHERE album_id = ? AND id = ?')
            .get(target.album.manifest.id, 'tag-a') as { asset_count: number } | undefined
        expect(cache?.asset_count).toBe(1)
    })

    it('复制完成后发出 asset.written 事件供扩展维护自有数据', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(source.album, source.db, 1, await pngBytes(9, 9, '#445566'))

        const events: { albumId: string; seq: number }[] = []
        const off = on('asset.written', (event) => {
            events.push({ albumId: event.albumId, seq: event.seq })
        })
        try {
            const copied = await copyAssetToAlbum({
                database: source.db,
                dataDir: join(workDir as string, 'data'),
                albumId: source.album.manifest.id,
                seq: 1,
                targetAlbumId: target.album.manifest.id,
                deviceId,
            })
            expect(events).toEqual([{ albumId: target.album.manifest.id, seq: copied.seq }])
        } finally {
            off()
        }
    })

    it('同相册复制报 BAD_REQUEST', async () => {
        const source = setupAlbum('源相册')
        addAsset(source.album, source.db, 1, await pngBytes(10, 10, '#000000'))

        await expect(
            copyAssetToAlbum({
                database: source.db,
                dataDir: join(workDir as string, 'data'),
                albumId: source.album.manifest.id,
                seq: 1,
                targetAlbumId: source.album.manifest.id,
                deviceId,
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('目标相册不存在报 NOT_FOUND，目标为关联相册报 CONFLICT', async () => {
        const source = setupAlbum('源相册')
        addAsset(source.album, source.db, 1, await pngBytes(10, 10, '#000000'))

        await expect(
            copyAssetToAlbum({
                database: source.db,
                dataDir: join(workDir as string, 'data'),
                albumId: source.album.manifest.id,
                seq: 1,
                targetAlbumId: '0123456789ab',
                deviceId,
            }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })

        const linkedRoot = join(workDir as string, 'linked-source')
        mkdirSync(linkedRoot, { recursive: true })
        const linked = setupAlbum('linked-album', 'linked', linkedRoot)
        await expect(
            copyAssetToAlbum({
                database: source.db,
                dataDir: join(workDir as string, 'data'),
                albumId: source.album.manifest.id,
                seq: 1,
                targetAlbumId: linked.album.manifest.id,
                deviceId,
            }),
        ).rejects.toMatchObject({ code: 'CONFLICT' })
        expect(existsSync(join(linkedRoot, '0000'))).toBe(false)
    })

    it('视频资产只登记不生成缩略图', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        const data = Buffer.from('not-a-real-video')
        addAsset(source.album, source.db, 1, data, 'video')

        const copied = await copyAssetToAlbum({
            database: source.db,
            dataDir: join(workDir as string, 'data'),
            albumId: source.album.manifest.id,
            seq: 1,
            targetAlbumId: target.album.manifest.id,
            deviceId,
        })

        expect(copied.analyzed).toBe(false)
        const thumbs = source.db
            .prepare(
                'SELECT COUNT(*) AS total FROM thumbs.thumb_index WHERE album_id = ? AND asset_seq = ?',
            )
            .get(target.album.manifest.id, copied.seq) as { total: number }
        expect(thumbs.total).toBe(0)
        const row = source.db
            .prepare('SELECT width, height FROM assets WHERE album_id = ? AND seq = ?')
            .get(target.album.manifest.id, copied.seq) as { width: number; height: number }
        expect(row.width).toBe(128)
        expect(row.height).toBe(96)
    })

    it('源资产不存在或已删除报 NOT_FOUND', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(source.album, source.db, 1, await pngBytes(10, 10, '#000000'))
        source.db
            .prepare('UPDATE assets SET deleted_at = 1 WHERE album_id = ? AND seq = 1')
            .run(source.album.manifest.id)

        await expect(
            copyAssetToAlbum({
                database: source.db,
                dataDir: join(workDir as string, 'data'),
                albumId: source.album.manifest.id,
                seq: 1,
                targetAlbumId: target.album.manifest.id,
                deviceId,
            }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    })

    it('带编辑结果时写入新字节而不是原文件', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(source.album, source.db, 1, await pngBytes(32, 24, '#ff8800'))
        const edited = await pngBytes(64, 48, '#0055ff')
        const dataUrl = `data:image/png;base64,${edited.toString('base64')}`

        const copied = await copyAssetToAlbum({
            database: source.db,
            dataDir: join(workDir as string, 'data'),
            albumId: source.album.manifest.id,
            seq: 1,
            targetAlbumId: target.album.manifest.id,
            deviceId,
            dataUrl,
        })

        const row = source.db
            .prepare(
                'SELECT storage_key, width, height, size FROM assets WHERE album_id = ? AND seq = ?',
            )
            .get(target.album.manifest.id, copied.seq) as {
            storage_key: string
            width: number
            height: number
            size: number
        }
        expect(row.width).toBe(64)
        expect(row.height).toBe(48)
        expect(row.size).toBe(edited.length)
        const written = readFileSync(join(target.album.mediaRootPath, row.storage_key))
        expect(written.equals(edited)).toBe(true)
    })

    it('带非法编辑结果时报 BAD_REQUEST', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(source.album, source.db, 1, await pngBytes(8, 8, '#000000'))

        await expect(
            copyAssetToAlbum({
                database: source.db,
                dataDir: join(workDir as string, 'data'),
                albumId: source.album.manifest.id,
                seq: 1,
                targetAlbumId: target.album.manifest.id,
                deviceId,
                dataUrl: 'not-a-data-url',
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('失败路径不残留编辑导出的临时文件', async () => {
        const source = setupAlbum('源相册')
        const target = setupAlbum('目标相册')
        addAsset(source.album, source.db, 1, await pngBytes(16, 16, '#334455'))
        const edited = await pngBytes(32, 32, '#665544')
        // 合法数据 URL 先落临时文件，随后写入阶段必然失败，用于验证 finally 清理。
        const dataUrl = `data:image/png;base64,${edited.toString('base64')}`
        // 让资产分析阶段抛错：此时临时导出文件已写入，必须由 finally 清理。
        const spy = vi
            .spyOn(analyzeModule, 'analyzeAssetFile')
            .mockRejectedValue(new Error('模拟分析失败'))

        try {
            await expect(
                copyAssetToAlbum({
                    database: source.db,
                    dataDir: join(workDir as string, 'data'),
                    albumId: source.album.manifest.id,
                    seq: 1,
                    targetAlbumId: target.album.manifest.id,
                    deviceId,
                    dataUrl,
                }),
            ).rejects.toThrow('模拟分析失败')
        } finally {
            spy.mockRestore()
        }

        const exportDir = join(workDir as string, 'data', 'cache', 'edit-export')
        // 缓存目录要么不存在，要么为空：无论哪条失败分支都不能留下临时导出。
        if (existsSync(exportDir)) {
            expect(readdirSync(exportDir)).toHaveLength(0)
        }
    })
})
