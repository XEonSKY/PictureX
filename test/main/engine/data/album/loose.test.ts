import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/engine/data/database'
import { closeAllAlbumDatabases } from '../../../../../src/main/engine/data/album'
import {
    ensureLooseAlbum,
    linkLooseFile,
    looseAlbumName,
    looseRootPath,
    unbindLooseAssets,
} from '../../../../../src/main/engine/data/album/loose.ts'

const deviceId = '7a3f91c2'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    // 关联/散装登记现会经 syncAlbumAssets 打开相册 index.db（缓存连接），关闭后 Windows 才能删临时目录。
    closeAllAlbumDatabases()
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 建一个散装媒体环境：两个不同目录各放一张图。
 *
 * @returns 数据库与两个目录
 */
async function setup(): Promise<{ db: AppDatabase; first: string; second: string }> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-loose-'))
    const first = join(workDir, 'downloads')
    const second = join(workDir, 'screenshots', 'raw')
    mkdirSync(first, { recursive: true })
    mkdirSync(second, { recursive: true })
    const jpeg = await sharp({
        create: { width: 40, height: 30, channels: 3, background: { r: 20, g: 60, b: 120 } },
    })
        .jpeg()
        .toBuffer()
    writeFileSync(join(first, 'a.jpg'), jpeg)
    writeFileSync(join(second, 'b.jpg'), jpeg)
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    return { db, first, second }
}

describe('散装媒体逻辑相册', () => {
    it('逻辑相册数据目录被删除后重新登记时按同一 ID 重建', async () => {
        const { db } = await setup()
        const albumId = ensureLooseAlbum(db, workDir as string)
        const dataDir = join(workDir as string, 'link', albumId)
        expect(existsSync(join(dataDir, 'album.json'))).toBe(true)

        rmSync(dataDir, { recursive: true, force: true })
        const again = ensureLooseAlbum(db, workDir as string)

        expect(again).toBe(albumId)
        expect(existsSync(join(dataDir, 'album.json'))).toBe(true)
    })

    it('不同目录的文件进同一个逻辑相册，存储键是绝对路径', async () => {
        const { db, first, second } = await setup()
        const one = await linkLooseFile({
            database: db,
            deviceId,
            filePath: join(first, 'a.jpg'),
        })
        const two = await linkLooseFile({
            database: db,
            deviceId,
            filePath: join(second, 'b.jpg'),
        })
        expect(two.albumId).toBe(one.albumId)
        expect(two.created).toBe(true)
        const albums = db.prepare('SELECT id, name, root_path, kind FROM albums').all() as {
            id: string
            name: string
            root_path: string
            kind: string
        }[]
        expect(albums).toHaveLength(1)
        expect(albums[0]?.name).toBe(looseAlbumName)
        expect(albums[0]?.root_path).toBe(looseRootPath)
        expect(albums[0]?.kind).toBe('linked')
        const keys = db.prepare('SELECT storage_key FROM assets ORDER BY seq').all() as {
            storage_key: string
        }[]
        expect(keys.map((row) => row.storage_key.split('\\').join('/'))).toEqual([
            join(first, 'a.jpg').split('\\').join('/'),
            join(second, 'b.jpg').split('\\').join('/'),
        ])
    })

    it('同一文件重复关联只登记一次', async () => {
        const { db, first } = await setup()
        const path = join(first, 'a.jpg')
        const one = await linkLooseFile({ database: db, deviceId, filePath: path })
        const two = await linkLooseFile({ database: db, deviceId, filePath: path })
        expect(two).toEqual({ albumId: one.albumId, seq: one.seq, created: false })
        const count = db.prepare('SELECT COUNT(*) AS n FROM assets').get() as { n: number }
        expect(count.n).toBe(1)
    })

    it('文件消失后自动解绑，记录连同关联行一起清掉', async () => {
        const { db, first, second } = await setup()
        const linked = await linkLooseFile({
            database: db,
            deviceId,
            filePath: join(first, 'a.jpg'),
        })
        await linkLooseFile({ database: db, deviceId, filePath: join(second, 'b.jpg') })
        db.prepare(
            "INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, 'tag-1', 1)",
        ).run(linked.albumId, linked.seq)
        rmSync(join(first, 'a.jpg'))
        expect(unbindLooseAssets(db, linked.albumId)).toEqual({ removed: 1 })
        const keys = db.prepare('SELECT storage_key FROM assets').all() as { storage_key: string }[]
        expect(keys).toHaveLength(1)
        const tags = db.prepare('SELECT COUNT(*) AS n FROM asset_tags').get() as { n: number }
        expect(tags.n).toBe(0)
    })

    it('整个目录不可达时保留记录，不当作文件被删', async () => {
        const { db, first } = await setup()
        const linked = await linkLooseFile({
            database: db,
            deviceId,
            filePath: join(first, 'a.jpg'),
        })
        rmSync(first, { recursive: true, force: true })
        expect(existsSync(first)).toBe(false)
        expect(unbindLooseAssets(db, linked.albumId)).toEqual({ removed: 0 })
    })

    it('文件已被别的关联相册收录时自动解绑', async () => {
        const { db, first } = await setup()
        const linked = await linkLooseFile({
            database: db,
            deviceId,
            filePath: join(first, 'a.jpg'),
        })
        // 另一个「关联文件夹」相册登记了同一路径。
        db.prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at, kind)
             VALUES ('0a1b2c3d4e5f', ?, '关联', 2, 0, '{}', 'online', 1, 1, 'linked')`,
        ).run(first)
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
             VALUES ('0a1b2c3d4e5f', 1, '00000001', ?, 'x', 'a.jpg', 'a.jpg', 'jpg',
                'image/jpeg', 'image', 1, 40, 30, NULL, NULL, 1)`,
        ).run(deviceId)
        expect(unbindLooseAssets(db, linked.albumId)).toEqual({ removed: 1 })
    })
})
