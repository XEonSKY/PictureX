/**
 * Pixiv 手动补全缺页：按作品求差集补齐，已有页计入 skipped。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import {
    closeAllAlbumDatabases,
    createAlbumPackage,
    type AlbumPackage,
} from '../../../../src/main/engine/data/album'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { fillPixivPages } from '../../../../src/main/engine/pixiv/pages.ts'
import { savePixivCredentials } from '../../../../src/main/engine/pixiv/credentials.ts'

/** 测试用设备 ID。 */
const deviceId = '7a3f91c2'

/** 测试用作品 ID。 */
const illustId = '65432109'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    // 相册索引库使用缓存连接：测试目录删除前必须关闭，否则 Windows 上报 EBUSY。
    closeAllAlbumDatabases()
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建带相册包与一件已登记 p0 的临时环境。
 *
 * @returns 相册包、数据库与相册 ID
 */
function setupAlbum(): { album: AlbumPackage; db: AppDatabase } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-fill-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '补全相册' })
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '补全相册', 2, 0, '{}', 'online', 1, 1)`,
    ).run(album.manifest.id, root)
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
         VALUES (?, 1, '00000001', ?, ?, '0000/00000001.jpg', ?, 'jpg', 'image/jpeg', 'image',
            1000, 8, 6, 'hash', 1000, 1000)`,
    ).run(
        album.manifest.id,
        deviceId,
        `${deviceId}-${album.manifest.id}-00000001`,
        `${illustId}_p0.jpg`,
    )
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, 1, ?, 0)',
    ).run(album.manifest.id, illustId)
    // 作品元数据已同步（3 页地址），图片只下了 p0。
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
        ) VALUES (?, '三页作品', '画师', '77', 3, NULL, '["風景"]', '["风景"]', ?, 0, 1000, 'ok', 1000)`,
    ).run(
        illustId,
        JSON.stringify(
            [0, 1, 2].map((index) => `https://i.pximg.net/${illustId}_p${String(index)}.jpg`),
        ),
    )
    savePixivCredentials(workDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return { album, db }
}

/**
 * 生成一张纯色 PNG。
 *
 * @returns PNG 字节
 */
async function pngBytes(): Promise<Buffer> {
    return sharp({ create: { width: 8, height: 6, channels: 3, background: '#22aa66' } })
        .png()
        .toBuffer()
}

describe('Pixiv 手动补全缺页', () => {
    it('只补缺失的 p1/p2，已有页计入 skipped', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        const png = await pngBytes()
        const requested: string[] = []
        const fetchImpl = async (url: string): Promise<Response> => {
            requested.push(url)
            return new Response(new Uint8Array(png), {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        }

        const result = await fillPixivPages({
            database: db,
            dataDir: workDir as string,
            albumId,
            deviceId,
            fetchImpl,
        })

        expect(result).toEqual({ works: 1, downloaded: 2, failed: 0, skipped: 1 })
        expect(requested).toEqual([
            `https://i.pximg.net/${illustId}_p1.jpg`,
            `https://i.pximg.net/${illustId}_p2.jpg`,
        ])
        const pages = db
            .prepare(
                'SELECT page_index FROM pixiv_links WHERE album_id = ? ORDER BY page_index ASC',
            )
            .all(albumId) as unknown as { page_index: number }[]
        expect(pages.map((row) => row.page_index)).toEqual([0, 1, 2])

        // 幂等：再补一次已经没有缺页。
        const again = await fillPixivPages({
            database: db,
            dataDir: workDir as string,
            albumId,
            deviceId,
            fetchImpl,
        })
        expect(again).toEqual({ works: 1, downloaded: 0, failed: 0, skipped: 3 })
        expect(requested).toHaveLength(2)
    })

    it('限定资产序号时只处理对应作品', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        const png = await pngBytes()

        const result = await fillPixivPages({
            database: db,
            dataDir: workDir as string,
            albumId,
            deviceId,
            seqs: [1],
            fetchImpl: async () =>
                new Response(new Uint8Array(png), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }),
        })
        expect(result).toEqual({ works: 1, downloaded: 2, failed: 0, skipped: 1 })

        const empty = await fillPixivPages({
            database: db,
            dataDir: workDir as string,
            albumId,
            deviceId,
            seqs: [999],
            fetchImpl: async () =>
                new Response(new Uint8Array(png), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                }),
        })
        expect(empty).toEqual({ works: 0, downloaded: 0, failed: 0, skipped: 0 })
    })
})
