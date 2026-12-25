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
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { createAlbumPackage, type AlbumPackage } from '../../../../src/main/data/album'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database'
import { formatSeq } from '../../../../src/main/data/id'
import { exportAssets } from '../../../../src/main/domain/exports/index.ts'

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
    workDir = mkdtempSync(join(tmpdir(), 'picturex-export-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '导出' })
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '导出', 2, 0, '{}', 'online', 1, 1)`,
    ).run(album.manifest.id, root)
    return { album, db }
}

/**
 * 写入媒体文件并登记资产。
 *
 * @param album 相册包
 * @param db 数据库
 * @param seq 序号
 * @param ext 扩展名
 * @param content 文件内容
 * @param deletedAt 删除时间，非空表示已删除
 * @returns 存储键
 */
function addAsset(
    album: AlbumPackage,
    db: AppDatabase,
    seq: number,
    ext: string,
    content: string | Buffer,
    deletedAt: number | null = null,
): string {
    const seqHex = formatSeq(seq)
    const partition = seqHex.slice(0, 4)
    const storageKey = `${partition}/${seqHex}.${ext}`
    const path = join(album.mediaRootPath, partition, `${seqHex}.${ext}`)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, added_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        album.manifest.id,
        seq,
        seqHex,
        deviceId,
        `${deviceId}-${album.manifest.id}-${seqHex}`,
        storageKey,
        `${seqHex}.${ext}`,
        ext,
        'application/octet-stream',
        'image',
        Buffer.byteLength(content),
        1000,
        deletedAt,
    )
    return storageKey
}

describe('资产导出', () => {
    it('导出全部未删除资产并保持内容', async () => {
        const { album, db } = setupAlbum()
        addAsset(album, db, 1, 'png', 'alpha')
        addAsset(album, db, 2, 'jpg', 'beta')
        addAsset(album, db, 3, 'png', 'gamma', 2000)

        const targetDir = join(workDir!, 'out', 'nested')
        const result = await exportAssets({ database: db, albumId: album.manifest.id, targetDir })

        expect(result).toEqual({ exported: 2, failed: 0, total: 2 })
        expect(readFileSync(join(targetDir, '00000001.png'), 'utf8')).toBe('alpha')
        expect(readFileSync(join(targetDir, '00000002.jpg'), 'utf8')).toBe('beta')
        expect(existsSync(join(targetDir, '00000003.png'))).toBe(false)
    })

    it('按序号筛选并在重名时追加后缀', async () => {
        const { album, db } = setupAlbum()
        addAsset(album, db, 1, 'png', 'alpha')
        addAsset(album, db, 2, 'png', 'beta')
        addAsset(album, db, 3, 'png', 'gamma')
        const targetDir = join(workDir!, 'out')

        const first = await exportAssets({
            database: db,
            albumId: album.manifest.id,
            targetDir,
            seqs: [1, 3],
        })
        expect(first).toEqual({ exported: 2, failed: 0, total: 2 })
        expect(existsSync(join(targetDir, '00000002.png'))).toBe(false)

        const second = await exportAssets({
            database: db,
            albumId: album.manifest.id,
            targetDir,
            seqs: [1],
        })
        expect(second).toEqual({ exported: 1, failed: 0, total: 1 })
        expect(readFileSync(join(targetDir, '00000001-1.png'), 'utf8')).toBe('alpha')
    })

    it('拒绝导出媒体根之外的路径', async () => {
        const { album, db } = setupAlbum()
        addAsset(album, db, 1, 'png', 'alpha')
        writeFileSync(join(album.root, 'escape.txt'), 'outside')
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            album.manifest.id,
            2,
            formatSeq(2),
            deviceId,
            `${deviceId}-${album.manifest.id}-${formatSeq(2)}`,
            '../escape.txt',
            'escape.txt',
            'txt',
            'text/plain',
            'image',
            7,
            1000,
        )

        const targetDir = join(workDir!, 'out')
        const result = await exportAssets({ database: db, albumId: album.manifest.id, targetDir })

        expect(result).toEqual({ exported: 1, failed: 1, total: 2 })
        expect(readdirSync(targetDir)).toEqual(['00000001.png'])
    })

    it('优先保留原文件名，重名追加序号', async () => {
        const { album, db } = setupAlbum()
        addAsset(album, db, 1, 'png', 'alpha')
        addAsset(album, db, 2, 'png', 'beta')
        // 模拟导入时保留了原文件名，且两条记录同名。
        const rename = db.prepare('UPDATE assets SET filename = ? WHERE album_id = ? AND seq = ?')
        rename.run('旅行 照片.png', album.manifest.id, 1)
        rename.run('旅行 照片.png', album.manifest.id, 2)

        const targetDir = join(workDir!, 'out')
        const result = await exportAssets({ database: db, albumId: album.manifest.id, targetDir })

        expect(result).toEqual({ exported: 2, failed: 0, total: 2 })
        const files = readdirSync(targetDir).sort()
        expect(files).toEqual(['旅行 照片-1.png', '旅行 照片.png'])
    })

    it('导出时清洗非法字符并按目标格式改扩展名', async () => {
        const { album, db } = setupAlbum()
        const png = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 200 } },
        })
            .png()
            .toBuffer()
        addAsset(album, db, 1, 'png', png)
        db.prepare('UPDATE assets SET filename = ? WHERE album_id = ? AND seq = ?').run(
            'a:b*c?.png',
            album.manifest.id,
            1,
        )

        const targetDir = join(workDir!, 'out')
        await exportAssets({
            database: db,
            albumId: album.manifest.id,
            targetDir,
            format: 'webp',
        })

        expect(readdirSync(targetDir)).toEqual(['a_b_c_.webp'])
    })

    it('按格式转码图片', async () => {
        const { album, db } = setupAlbum()
        const png = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 220, g: 40, b: 40 } },
        })
            .png()
            .toBuffer()
        addAsset(album, db, 1, 'png', png)
        const target = join(workDir ?? '', 'out')
        const result = await exportAssets({
            database: db,
            albumId: album.manifest.id,
            targetDir: target,
            format: 'webp',
        })
        expect(result).toMatchObject({ exported: 1, failed: 0 })
        const files = readdirSync(target)
        expect(files).toEqual([`${formatSeq(1)}.webp`])
        // 读取文件头判断格式，避免再次打开文件句柄影响 Windows 下的清理。
        const header = readFileSync(join(target, files[0] ?? ''))
            .subarray(0, 4)
            .toString('ascii')
        expect(header).toBe('RIFF')
    })

    it('并发转码导出同名目标时各自落位，不互相覆盖', async () => {
        const { album, db } = setupAlbum()
        const png = await sharp({
            create: { width: 8, height: 8, channels: 3, background: { r: 210, g: 80, b: 30 } },
        })
            .png()
            .toBuffer()
        addAsset(album, db, 1, 'png', png)
        const targetDir = join(workDir ?? '', 'out')

        const results = await Promise.all(
            Array.from({ length: 3 }, () =>
                exportAssets({
                    database: db,
                    albumId: album.manifest.id,
                    targetDir,
                    format: 'webp',
                }),
            ),
        )

        expect(results.every((item) => item.exported === 1)).toBe(true)
        const files = readdirSync(targetDir).sort()
        expect(files).toHaveLength(3)
        expect(files.every((name) => name.startsWith(`${formatSeq(1)}`))).toBe(true)
        expect(files.some((name) => name.endsWith('.tmp'))).toBe(false)
    })
})
