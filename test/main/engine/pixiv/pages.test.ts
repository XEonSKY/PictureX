/**
 * Pixiv 缺页下载：3 页作品、相册只有 p0 时只补 p1/p2，且失败不中断整批。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
import { savePixivCredentials } from '../../../../src/main/engine/pixiv/credentials.ts'
import { downloadMissingPages } from '../../../../src/main/engine/pixiv/pages.ts'
import { syncAlbumPixiv } from '../../../../src/main/engine/pixiv/sync.ts'

/** 测试用设备 ID。 */
const deviceId = '7a3f91c2'

/** 测试用作品 ID。 */
const illustId = '98765432'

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
 * 创建带相册包的临时环境，并写入只有 p0 的资产。
 *
 * @returns 相册包、数据库与相册 ID
 */
function setupAlbum(): { album: AlbumPackage; db: AppDatabase } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-pages-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '缺页相册' })
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '缺页相册', 2, 0, '{}', 'online', 1, 1)`,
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
    // p0 已登记链接，缺页集合因此只剩 p1 / p2。
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, 1, ?, 0)',
    ).run(album.manifest.id, illustId)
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
    return sharp({ create: { width: 8, height: 6, channels: 3, background: '#3366ff' } })
        .png()
        .toBuffer()
}

/**
 * 构造 3 页作品详情。
 *
 * @returns 插画详情
 */
function makeDetail(): {
    id: string
    title: string
    userName: string
    userId: string
    pageCount: number
    urls: string[]
    thumbUrl: string
    tags: string[]
    translatedTags: string[]
    isUgoira: boolean
} {
    return {
        id: illustId,
        title: '三页作品',
        userName: '画师',
        userId: '77',
        pageCount: 3,
        urls: [0, 1, 2].map((index) => `https://i.pximg.net/${illustId}_p${String(index)}.jpg`),
        thumbUrl: `https://i.pximg.net/${illustId}_square.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

describe('Pixiv 缺页下载', () => {
    it('相册只有 p0 时只下载 p1/p2 并登记为新资产', async () => {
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

        const progress: { done: number; total: number }[] = []
        const result = await syncAlbumPixiv({
            database: db,
            dataDir: workDir as string,
            albumId,
            clientFactory: () => ({ illustDetail: async () => makeDetail() }) as never,
            fetchImpl,
            onProgress: (value) => progress.push({ done: value.done, total: value.total }),
        })

        expect(requested).toEqual([
            `https://i.pximg.net/${illustId}_p1.jpg`,
            `https://i.pximg.net/${illustId}_p2.jpg`,
        ])
        // 补页新增 2 个资产：分母从 1 增加到 3，完成数同步增加，最终两者相等。
        expect(progress[0]).toEqual({ done: 0, total: 1 })
        expect(progress.at(-1)).toEqual({ done: 3, total: 3 })
        expect(result).toMatchObject({
            linked: 1,
            missing: 0,
            failed: 0,
            fromCache: 0,
            fetched: 1,
            downloaded: 2,
            downloadFailed: 0,
        })

        // 元数据齐全：3 页地址都落在本地作品缓存里。
        const work = db
            .prepare('SELECT page_urls_json, title FROM pixiv_illusts WHERE id = ?')
            .get(illustId) as { page_urls_json: string; title: string }
        expect(JSON.parse(work.page_urls_json)).toHaveLength(3)
        expect(work.title).toBe('三页作品')

        const rows = db
            .prepare(
                `SELECT a.seq, a.filename, a.ext, l.page_index
                 FROM pixiv_links AS l JOIN assets AS a
                   ON a.album_id = l.album_id AND a.seq = l.asset_seq
                 WHERE l.album_id = ? ORDER BY l.page_index`,
            )
            .all(albumId) as unknown as {
            seq: number
            filename: string
            ext: string
            page_index: number
        }[]
        expect(rows.map((row) => row.page_index)).toEqual([0, 1, 2])
        expect(rows.map((row) => row.filename)).toEqual([
            `${illustId}_p0.jpg`,
            `${illustId}_p1.png`,
            `${illustId}_p2.png`,
        ])
        // 落盘沿用导入路径：媒体目录里确实有这两个文件。
        const downloaded = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ? AND seq > 1')
            .all(albumId) as unknown as { storage_key: string }[]
        expect(downloaded).toHaveLength(2)
        for (const row of downloaded) {
            expect(existsSync(join(album.mediaRootPath, row.storage_key))).toBe(true)
            expect(readFileSync(join(album.mediaRootPath, row.storage_key)).byteLength).toBe(
                png.byteLength,
            )
        }

        // 幂等：再跑一遍同样的缺页检查不会重复下载。
        const again = await downloadMissingPages({
            database: db,
            dataDir: workDir as string,
            albumId,
            deviceId,
            illustId,
            urls: makeDetail().urls,
            tags: [],
            fetchImpl,
        })
        expect(again).toEqual({ downloaded: 0, failed: 0 })
        expect(requested).toHaveLength(2)
    })

    it('downloadMissingPages=false 时只写元数据，完全不下载原图', async () => {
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

        const result = await syncAlbumPixiv({
            database: db,
            dataDir: workDir as string,
            albumId,
            downloadMissingPages: false,
            clientFactory: () => ({ illustDetail: async () => makeDetail() }) as never,
            fetchImpl,
        })

        expect(requested).toEqual([])
        expect(result).toMatchObject({ linked: 1, downloaded: 0, downloadFailed: 0 })
        const pages = db
            .prepare('SELECT page_index FROM pixiv_links WHERE album_id = ?')
            .all(albumId) as unknown as { page_index: number }[]
        expect(pages).toHaveLength(1)
        const work = db
            .prepare('SELECT page_urls_json FROM pixiv_illusts WHERE id = ?')
            .get(illustId) as { page_urls_json: string }
        expect(JSON.parse(work.page_urls_json)).toHaveLength(3)
    })

    it('单页失败只记该页失败，不中断其余页', async () => {
        const { album, db } = setupAlbum()
        const albumId = album.manifest.id
        const png = await pngBytes()
        const requested: string[] = []
        const fetchImpl = async (url: string): Promise<Response> => {
            requested.push(url)
            if (url.endsWith('_p1.jpg')) {
                return new Response('boom', { status: 500 })
            }
            return new Response(new Uint8Array(png), {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        }

        const result = await downloadMissingPages({
            database: db,
            dataDir: workDir as string,
            albumId,
            deviceId,
            illustId,
            urls: makeDetail().urls,
            tags: [],
            fetchImpl,
        })

        expect(requested).toHaveLength(2)
        expect(result).toEqual({ downloaded: 1, failed: 1 })
        const pages = db
            .prepare(
                'SELECT page_index FROM pixiv_links WHERE album_id = ? ORDER BY page_index ASC',
            )
            .all(albumId) as unknown as { page_index: number }[]
        expect(pages.map((row) => row.page_index)).toEqual([0, 2])
    })
})
