/**
 * Pixiv 批量下载：文件夹目标落盘、失败作品收集与收藏计数。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import sharp from 'sharp'
import { closeAllAlbumDatabases, createAlbumPackage } from '../../../../src/main/data/album'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import type { PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import { downloadPixivWorks } from '../../../../src/main/domain/pixiv/download.ts'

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
 * 创建临时数据目录与数据库。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-download-'))
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    return db
}

/**
 * 构造两页作品的详情。
 *
 * @param id 插画 ID
 * @returns 插画详情
 */
function makeDetail(id: string): PixivIllustDetail {
    return {
        id,
        title: `作品 ${id}`,
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount: 2,
        urls: [0, 1].map((index) => `https://img/${id}_p${String(index)}.jpg`),
        thumbUrl: `https://img/${id}_sq.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

/**
 * 构造固定字节的 PNG 响应。
 *
 * @param data 图片字节
 * @returns 响应
 */
function pngResponse(data: Buffer): Response {
    return new Response(new Uint8Array(data), {
        status: 200,
        headers: { 'content-type': 'image/png' },
    })
}

/**
 * 生成一张可被导入流水线解码的 PNG。
 *
 * @returns PNG 字节
 */
async function realPng(): Promise<Buffer> {
    return sharp({ create: { width: 8, height: 6, channels: 3, background: '#3366cc' } })
        .png()
        .toBuffer()
}

/**
 * 创建带可写相册行的临时环境。
 *
 * @returns 应用数据库与相册 ID
 */
function createAlbumFixture(): { db: AppDatabase; albumId: string } {
    const db = createFixture()
    const root = join(workDir as string, 'album')
    const album = createAlbumPackage(root, { name: '下载相册' })
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, status)
         VALUES (?, ?, '下载相册', 2, 'online')`,
    ).run(album.manifest.id, root)
    return { db, albumId: album.manifest.id }
}

describe('Pixiv 批量下载', () => {
    it('文件夹目标按 {id}_p{n}.{ext} 落盘，并统计页数', async () => {
        const db = createFixture()
        const dir = join(workDir as string, 'out')
        const png = Buffer.from('fake-png-bytes')
        const requested: string[] = []

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: { illustDetail: async (id) => makeDetail(id) },
            illustIds: ['401'],
            target: { kind: 'folder', dir },
            ugoiraToGif: true,
            bookmarkAfter: false,
            fetchImpl: async (url) => {
                requested.push(url)
                return pngResponse(png)
            },
        })

        expect(requested).toHaveLength(2)
        expect(result).toMatchObject({
            works: 1,
            pages: 2,
            failed: 0,
            failedIllustIds: [],
            bookmarked: 0,
            albumId: null,
            dir,
        })
        for (const index of [0, 1]) {
            const path = join(dir, `401_p${String(index)}.png`)
            expect(existsSync(path)).toBe(true)
            expect(readFileSync(path).byteLength).toBe(png.byteLength)
        }
        // 详情写入本地作品缓存，后续同步无需再拉一次。
        const work = db.prepare('SELECT title FROM pixiv_illusts WHERE id = ?').get('401') as
            { title: string } | undefined
        expect(work?.title).toBe('作品 401')
    })

    it('相册目标跳过页级断点里已成功的页，只下载缺失页', async () => {
        const { db, albumId } = createAlbumFixture()
        const png = await realPng()
        const requested: string[] = []
        const root = join(workDir as string, 'album')
        // 上次任务已把 p0 落盘成功：断点与本地文件都在，本次只应请求 p1。
        insertAlbumAsset(db, albumId, 1, '701_p0.jpg', '701_p0.jpg')
        writeFileSync(join(root, '701_p0.jpg'), png)
        db.prepare(
            `INSERT INTO pixiv_download_pages (album_id, illust_id, page_index, status, bytes, updated_at)
             VALUES (?, '701', 0, 'ok', ?, 1)`,
        ).run(albumId, png.byteLength)

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: { illustDetail: async (id) => makeDetail(id) },
            illustIds: ['701'],
            target: { kind: 'album', albumId },
            ugoiraToGif: true,
            bookmarkAfter: false,
            fetchImpl: async (url) => {
                requested.push(url)
                return pngResponse(png)
            },
        })

        expect(requested).toEqual(['https://img/701_p1.jpg'])
        expect(result).toMatchObject({
            works: 1,
            pages: 1,
            failed: 0,
            partial: false,
            partialIllustIds: [],
            missingPages: 0,
        })
        const stored = db
            .prepare(
                `SELECT status, bytes FROM pixiv_download_pages
                 WHERE illust_id = '701' AND page_index = 1`,
            )
            .get() as { status: string; bytes: number } | undefined
        expect(stored?.status).toBe('ok')
        expect(stored?.bytes).toBeGreaterThan(0)
        const links = db
            .prepare(
                "SELECT page_index FROM pixiv_links WHERE illust_id = '701' ORDER BY page_index",
            )
            .all() as unknown as { page_index: number }[]
        expect(links.map((row) => row.page_index)).toEqual([0, 1])
        // 下载落盘必须置「本地存在过」：作品库与本地计数都靠这一位增长。
        expect(
            db.prepare("SELECT has_local_ever AS flag FROM pixiv_illusts WHERE id = '701'").get(),
        ).toEqual({ flag: 1 })
    })

    it('页数或字节不完整时标记 partial 并给出缺失页数', async () => {
        const db = createFixture()
        const dir = join(workDir as string, 'out')
        const png = await realPng()

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: { illustDetail: async (id) => makeDetail(id) },
            illustIds: ['801'],
            target: { kind: 'folder', dir },
            ugoiraToGif: true,
            bookmarkAfter: false,
            fetchImpl: async (url) => {
                if (url.endsWith('_p1.jpg')) {
                    return new Response('blocked', {
                        status: 200,
                        headers: { 'content-type': 'text/html' },
                    })
                }
                return pngResponse(png)
            },
        })

        // 部分完成不计入 works（仅完整落盘才算成功），页数仍按实际落盘统计。
        expect(result).toMatchObject({
            works: 0,
            pages: 1,
            failed: 0,
            partial: true,
            partialIllustIds: ['801'],
            missingPages: 1,
        })
    })

    it('本地已有页但断点缺失时补记成功页并使完整性校验通过', async () => {
        const { db, albumId } = createAlbumFixture()
        const png = await realPng()
        const root = join(workDir as string, 'album')
        insertAlbumAsset(db, albumId, 1, '702_p0.jpg', '702_p0.jpg')
        writeFileSync(join(root, '702_p0.jpg'), png)
        const requested: string[] = []

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: { illustDetail: async (id) => makeDetail(id) },
            illustIds: ['702'],
            target: { kind: 'album', albumId },
            ugoiraToGif: true,
            bookmarkAfter: false,
            fetchImpl: async (url) => {
                requested.push(url)
                return pngResponse(png)
            },
        })

        expect(requested).toEqual(['https://img/702_p1.jpg'])
        expect(result).toMatchObject({ works: 1, pages: 1, partial: false, missingPages: 0 })
        const stored = db
            .prepare(
                `SELECT status, bytes FROM pixiv_download_pages
                 WHERE album_id = ? AND illust_id = '702' AND page_index = 0`,
            )
            .get(albumId) as { status: string; bytes: number } | undefined
        expect(stored).toEqual({ status: 'ok', bytes: png.byteLength })
    })

    it('断点写着成功但本地文件已不在时重新下载该页', async () => {
        const { db, albumId } = createAlbumFixture()
        const png = await realPng()
        const requested: string[] = []
        db.prepare(
            `INSERT INTO pixiv_download_pages (album_id, illust_id, page_index, status, bytes, updated_at)
             VALUES (?, '703', 0, 'ok', 9999, 1)`,
        ).run(albumId)

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: { illustDetail: async (id) => makeDetail(id) },
            illustIds: ['703'],
            target: { kind: 'album', albumId },
            ugoiraToGif: true,
            bookmarkAfter: false,
            fetchImpl: async (url) => {
                requested.push(url)
                return pngResponse(png)
            },
        })

        expect(requested).toEqual(['https://img/703_p0.jpg', 'https://img/703_p1.jpg'])
        expect(result).toMatchObject({ works: 1, pages: 2, partial: false, missingPages: 0 })
    })

    it('单作品失败计入 failedIllustIds 并继续下一个作品；NOT_FOUND 在本地标记 missing', async () => {
        const db = createFixture()
        const dir = join(workDir as string, 'out')
        const png = Buffer.from('fake-png-bytes')

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: {
                illustDetail: async (id) => {
                    if (id === '502') {
                        throw new AppError('NOT_FOUND', 'Pixiv 作品不存在或已删除')
                    }
                    if (id === '503') {
                        throw new AppError('UNAVAILABLE', 'Pixiv 请求失败：HTTP 503')
                    }
                    return makeDetail(id)
                },
            },
            illustIds: ['501', '502', '503'],
            target: { kind: 'folder', dir },
            ugoiraToGif: true,
            bookmarkAfter: true,
            fetchImpl: async () => pngResponse(png),
        })

        expect(result.works).toBe(1)
        expect(result.failed).toBe(2)
        expect(result.failedIllustIds).toEqual(['502', '503'])
        expect(existsSync(join(dir, '501_p0.png'))).toBe(true)
        // 只有明确删除/不可见（NOT_FOUND）才落 missing 标记；普通上游失败仍可下次重试。
        expect(
            (
                db.prepare('SELECT status FROM pixiv_illusts WHERE id = ?').get('502') as {
                    status: string
                }
            ).status,
        ).toBe('missing')
        expect(db.prepare('SELECT id FROM pixiv_illusts WHERE id = ?').get('503')).toBeUndefined()
        // 客户端没有 setBookmark 能力时不计数、也不报错。
        expect(result.bookmarked).toBe(0)
    })
})

/**
 * 构造仅含本地文件头、中央目录与结束记录的最小 ZIP。
 *
 * @param entries 条目名与内容
 * @returns ZIP 字节
 */
function buildZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
    const localParts: Buffer[] = []
    const centralParts: Buffer[] = []
    let localOffset = 0
    for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8')
        const data = entry.data
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(0, 8)
        local.writeUInt32LE(data.length, 18)
        local.writeUInt32LE(data.length, 22)
        local.writeUInt16LE(name.length, 26)
        localParts.push(local, name, data)
        const central = Buffer.alloc(46)
        central.writeUInt32LE(0x02014b50, 0)
        central.writeUInt16LE(20, 4)
        central.writeUInt16LE(20, 6)
        central.writeUInt16LE(0, 10)
        central.writeUInt32LE(data.length, 20)
        central.writeUInt32LE(data.length, 24)
        central.writeUInt16LE(name.length, 28)
        central.writeUInt32LE(localOffset, 42)
        centralParts.push(central, name)
        localOffset += 30 + name.length + data.length
    }
    const localFiles = Buffer.concat(localParts)
    const centralDirectory = Buffer.concat(centralParts)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(centralDirectory.length, 12)
    end.writeUInt32LE(localFiles.length, 16)
    return Buffer.concat([localFiles, centralDirectory, end])
}

/**
 * 向相册插入一条已落盘资产。
 *
 * @param db 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param filename 文件名
 * @param storageKey 存储键
 * @returns 无
 */
function insertAlbumAsset(
    db: AppDatabase,
    albumId: string,
    seq: number,
    filename: string,
    storageKey: string,
): void {
    const hex = seq.toString(16).padStart(8, '0')
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        albumId,
        seq,
        hex,
        '7a3f91c2',
        `7a3f91c2-${albumId}-${hex}`,
        storageKey,
        filename,
        filename.split('.').pop() ?? 'jpg',
        'image/jpeg',
        'image',
        1000 + seq,
    )
}

/**
 * 写入一条本地作品缓存。
 *
 * @param db 应用数据库
 * @param id 作品 ID
 * @param pageCount 页数
 * @param isUgoira 是否动图
 * @returns 无
 */
function insertCachedWork(db: AppDatabase, id: string, pageCount: number, isUgoira: boolean): void {
    const urls = Array.from(
        { length: pageCount },
        (_value, index) => `https://img/${id}_p${String(index)}.jpg`,
    )
    db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at)
         VALUES (?, '', '', '77', ?, NULL, '["風景"]', '[]', ?, ?, ?, 'ok', ?)`,
    ).run(id, pageCount, JSON.stringify(urls), isUgoira ? 1 : 0, Date.now(), Date.now())
}

describe('Pixiv 本地已有动图复用', () => {
    it('本地已有 GIF 时直接复用，零网络请求', async () => {
        const { db, albumId } = createAlbumFixture()
        const root = join(workDir as string, 'album')
        insertAlbumAsset(db, albumId, 1, '901.gif', '901.gif')
        writeFileSync(join(root, '901.gif'), 'GIF89a-data')
        let detailCalls = 0
        let metaCalls = 0
        let fetchCalls = 0

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: {
                illustDetail: async () => {
                    detailCalls += 1
                    throw new Error('本地已有 GIF 不应请求详情')
                },
                ugoiraMeta: async () => {
                    metaCalls += 1
                    throw new Error('本地已有 GIF 不应请求元数据')
                },
            },
            illustIds: ['901'],
            target: { kind: 'album', albumId },
            ugoiraToGif: true,
            bookmarkAfter: false,
            fetchImpl: async () => {
                fetchCalls += 1
                return pngResponse(Buffer.from('x'))
            },
        })

        expect({ detailCalls, metaCalls, fetchCalls }).toEqual({
            detailCalls: 0,
            metaCalls: 0,
            fetchCalls: 0,
        })
        expect(result).toMatchObject({ works: 1, pages: 1, failed: 0 })
        expect(
            db
                .prepare('SELECT page_index FROM pixiv_links WHERE album_id = ? AND illust_id = ?')
                .all(albumId, '901'),
        ).toEqual([{ page_index: 0 }])
    })

    it('本地帧文件完整时直接复用，不请求动图元数据与 ZIP', async () => {
        const { db, albumId } = createAlbumFixture()
        const root = join(workDir as string, 'album')
        insertCachedWork(db, '902', 2, true)
        insertAlbumAsset(db, albumId, 1, '902_p0.jpg', '902_p0.jpg')
        insertAlbumAsset(db, albumId, 2, '902_p1.jpg', '902_p1.jpg')
        writeFileSync(join(root, '902_p0.jpg'), 'frame-0')
        writeFileSync(join(root, '902_p1.jpg'), 'frame-1')
        let calls = 0

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: {
                illustDetail: async () => {
                    calls += 1
                    throw new Error('本地帧完整时不应请求详情')
                },
                ugoiraMeta: async () => {
                    calls += 1
                    throw new Error('本地帧完整时不应请求元数据')
                },
            },
            illustIds: ['902'],
            target: { kind: 'album', albumId },
            ugoiraToGif: false,
            bookmarkAfter: false,
            fetchImpl: async () => {
                calls += 1
                return pngResponse(Buffer.from('x'))
            },
        })

        expect(calls).toBe(0)
        expect(result).toMatchObject({ works: 1, pages: 2, failed: 0 })
        const pages = db
            .prepare(
                'SELECT page_index FROM pixiv_links WHERE album_id = ? AND illust_id = ? ORDER BY page_index',
            )
            .all(albumId, '902')
        expect(pages).toEqual([{ page_index: 0 }, { page_index: 1 }])
    })

    it('本地帧不完整时仍请求元数据并只补缺帧', async () => {
        const { db, albumId } = createAlbumFixture()
        const root = join(workDir as string, 'album')
        insertCachedWork(db, '903', 2, true)
        insertAlbumAsset(db, albumId, 1, '903_p0.jpg', '903_p0.jpg')
        writeFileSync(join(root, '903_p0.jpg'), 'frame-0-old')
        let metaCalls = 0
        const zip = buildZip([
            { name: '000000.jpg', data: Buffer.from('frame-0-new') },
            { name: '000001.jpg', data: Buffer.from('frame-1-new') },
        ])

        const result = await downloadPixivWorks({
            database: db,
            dataDir: workDir as string,
            client: {
                illustDetail: async (id) => ({
                    id,
                    title: '动图',
                    userName: '画师',
                    userId: '77',
                    authorAvatarUrl: null,
                    pageCount: 2,
                    urls: [],
                    thumbUrl: null,
                    tags: ['風景'],
                    translatedTags: [],
                    isUgoira: true,
                }),
                ugoiraMeta: async (id) => {
                    metaCalls += 1
                    return {
                        zipUrl: `https://img/${id}.zip`,
                        frames: [
                            { file: '000000.jpg', delay: 100 },
                            { file: '000001.jpg', delay: 100 },
                        ],
                    }
                },
            },
            illustIds: ['903'],
            target: { kind: 'album', albumId },
            ugoiraToGif: false,
            bookmarkAfter: false,
            fetchImpl: async () =>
                new Response(new Uint8Array(zip), {
                    status: 200,
                    headers: { 'content-type': 'application/zip' },
                }),
        })

        expect(metaCalls).toBe(1)
        expect(result).toMatchObject({ works: 1, pages: 1, failed: 0 })
        // 已有帧保持原字节，不被重写；只补缺失的第二帧。
        expect(readFileSync(join(root, '903_p0.jpg'), 'utf8')).toBe('frame-0-old')
        const pages = db
            .prepare(
                'SELECT page_index FROM pixiv_links WHERE album_id = ? AND illust_id = ? ORDER BY page_index',
            )
            .all(albumId, '903')
        expect(pages).toEqual([{ page_index: 0 }, { page_index: 1 }])
    })
})
