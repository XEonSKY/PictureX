/**
 * Pixiv 批量下载：文件夹目标落盘、失败作品收集与收藏计数。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import sharp from 'sharp'
import { closeAllAlbumDatabases, createAlbumPackage } from '../../../../src/main/engine/data/album'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import type { PixivIllustDetail } from '../../../../src/main/engine/pixiv/client.ts'
import { downloadPixivWorks } from '../../../../src/main/engine/pixiv/download.ts'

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
        // 上次任务已把 p0 落盘成功；本次只应请求 p1。断点按相册隔离，seed 需带 album_id（PIX-05）。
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
        expect(links.map((row) => row.page_index)).toEqual([1])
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

        expect(result).toMatchObject({
            works: 1,
            pages: 1,
            failed: 0,
            partial: true,
            partialIllustIds: ['801'],
            missingPages: 1,
        })
    })

    it('单作品失败计入 failedIllustIds 并继续下一个作品', async () => {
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
                    return makeDetail(id)
                },
            },
            illustIds: ['501', '502'],
            target: { kind: 'folder', dir },
            ugoiraToGif: true,
            bookmarkAfter: true,
            fetchImpl: async () => pngResponse(png),
        })

        expect(result.works).toBe(1)
        expect(result.failed).toBe(1)
        expect(result.failedIllustIds).toEqual(['502'])
        expect(existsSync(join(dir, '501_p0.png'))).toBe(true)
        // 客户端没有 setBookmark 能力时不计数、也不报错。
        expect(result.bookmarked).toBe(0)
    })
})
