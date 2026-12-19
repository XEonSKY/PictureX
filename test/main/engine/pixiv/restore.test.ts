/**
 * Pixiv 缺失图补全：只补标记行、幂等、取消即停。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { createAlbumPackage, type AlbumPackage } from '../../../../src/main/engine/data/album'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { PIXIV_LOCAL_FILE_MISSING } from '../../../../src/main/engine/pixiv/local-cache.ts'
import { restorePixivMissing } from '../../../../src/main/engine/pixiv/restore.ts'

/** 测试用设备 ID。 */
const deviceId = '7a3f91c2'

/** 缺失作品 ID。 */
const missingId = '11111111'

/** 完好的作品 ID，不应被碰。 */
const intactId = '22222222'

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
 * 生成纯色 PNG。
 *
 * @param color 颜色
 * @returns PNG 字节
 */
async function pngBytes(color = '#22aa66'): Promise<Buffer> {
    return sharp({ create: { width: 16, height: 12, channels: 3, background: color } })
        .png()
        .toBuffer()
}

/**
 * 构造带两件作品的临时相册：一件被标记文件缺失，一件完好。
 *
 * @returns 相册包与数据库
 */
async function setupAlbum(): Promise<{ album: AlbumPackage; db: AppDatabase }> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-restore-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '补全相册' })
    const mediaRoot = root
    const db = openAppDatabase(join(workDir as string, 'app.db'))
    database = db
    const albumId = album.manifest.id
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '补全相册', 2, 0, '{}', 'online', 1, 1)`,
    ).run(albumId, root)

    // 缺图作品：两页，但媒体文件都不在盘上，作品级标记为 file-missing。
    for (const [seq, pageIndex] of [
        [1, 0],
        [2, 1],
    ] as const) {
        const seqHex = String(seq).padStart(8, '0')
        db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1000, 8, 6, 'old', 1, 1)`,
        ).run(
            albumId,
            seq,
            seqHex,
            deviceId,
            `${deviceId}-${albumId}-${seqHex}`,
            `${seqHex.slice(0, 4)}/${seqHex}.jpg`,
            `${missingId}_p${String(pageIndex)}.jpg`,
        )
        db.prepare(
            'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
        ).run(albumId, seq, missingId, pageIndex)
    }
    db.prepare(
        'INSERT INTO pixiv_marks (album_id, illust_id, status, checked_at) VALUES (?, ?, ?, 1)',
    ).run(albumId, missingId, PIXIV_LOCAL_FILE_MISSING)

    // 完好作品：文件在盘上、没有缺失标记。
    const intactHex = '00000003'
    const intactDir = join(mediaRoot, '0000')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(intactDir, { recursive: true })
    writeFileSync(join(intactDir, `${intactHex}.jpg`), await pngBytes('#3366cc'))
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
         VALUES (?, 3, ?, ?, ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1000, 16, 12, 'ok', 1, 1)`,
    ).run(
        albumId,
        intactHex,
        deviceId,
        `${deviceId}-${albumId}-${intactHex}`,
        `0000/${intactHex}.jpg`,
        `${intactId}_p0.jpg`,
    )
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, 3, ?, 0)',
    ).run(albumId, intactId)

    const urls = JSON.stringify([
        `https://i.pximg.net/img-original/img/${missingId}_p0.png`,
        `https://i.pximg.net/img-original/img/${missingId}_p1.png`,
    ])
    db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at)
         VALUES (?, '两页作品', '画师', '77', 2, NULL, '[]', '[]', ?, 0, 1, 'ok', 1)`,
    ).run(missingId, urls)
    return { album, db }
}

describe('Pixiv 缺失图补全', () => {
    it('只补被标记为 file-missing 的行', async () => {
        const { album, db } = await setupAlbum()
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
        const progress: Array<[number, number, string]> = []

        const result = await restorePixivMissing({
            database: db,
            dataDir: workDir as string,
            albumId,
            target: 'original',
            fetchImpl,
            onProgress: (done, total, current) => progress.push([done, total, current]),
            onError: (_id, error) => {
                throw error instanceof Error ? error : new Error(String(error))
            },
        })

        // 只下了标记作品的两页，完好作品一次都没请求。
        expect(requested).toHaveLength(2)
        expect(requested.every((url) => url.includes(missingId))).toBe(true)
        expect(result).toEqual({ works: 1, linked: 2, downloaded: 2, failed: 0, fileMissing: 0 })
        expect(progress).toEqual([
            [1, 2, missingId],
            [2, 2, missingId],
        ])

        // 原地回填：仍然只有三条资产，序号没变，缺图的两条文件已落盘。
        const assets = db
            .prepare('SELECT seq, storage_key FROM assets WHERE album_id = ? ORDER BY seq ASC')
            .all(albumId) as unknown as { seq: number; storage_key: string }[]
        expect(assets.map((row) => row.seq)).toEqual([1, 2, 3])
        for (const row of assets) {
            expect(
                existsSync(
                    join(
                        album.manifest.id ? join(workDir as string, 'album', row.storage_key) : '',
                        '',
                    ),
                ),
            ).toBe(true)
        }
        // 标记已清除，缩略图已登记。
        const marks = db
            .prepare('SELECT COUNT(*) AS count FROM pixiv_marks WHERE album_id = ?')
            .get(albumId) as { count: number }
        expect(marks.count).toBe(0)
        const thumbs = db
            .prepare(
                "SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND state = 'ready'",
            )
            .get(albumId) as { count: number }
        expect(thumbs.count).toBeGreaterThanOrEqual(2)
    })

    it('幂等：重复执行不重复下载', async () => {
        const { album, db } = await setupAlbum()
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

        const first = await restorePixivMissing({
            database: db,
            dataDir: workDir as string,
            albumId,
            target: 'original',
            fetchImpl,
        })
        expect(first.downloaded).toBe(2)
        expect(requested).toHaveLength(2)

        // 第二、三轮：标记已清，待办为空，一次请求都不发。
        for (let round = 0; round < 2; round += 1) {
            const again = await restorePixivMissing({
                database: db,
                dataDir: workDir as string,
                albumId,
                target: 'original',
                fetchImpl,
            })
            expect(again).toEqual({ works: 0, linked: 0, downloaded: 0, failed: 0, fileMissing: 0 })
        }
        expect(requested).toHaveLength(2)
        // 文件仍在，没有被重复落盘覆盖成第二份。
        const files = [
            ...readdirSync(join(workDir as string, 'album', 'media', '01')),
            ...readdirSync(join(workDir as string, 'album', 'media', '02')),
        ]
        expect(files.filter((name) => name.endsWith('.png'))).toHaveLength(2)
    })

    it('取消即停：标记还在时下一次执行继续补', async () => {
        const { album, db } = await setupAlbum()
        const albumId = album.manifest.id
        const png = await pngBytes()
        const requested: string[] = []
        const controller = new AbortController()
        const fetchImpl = async (url: string): Promise<Response> => {
            requested.push(url)
            // 第一页下载完立刻取消，第二页不该被请求。
            controller.abort()
            return new Response(new Uint8Array(png), {
                status: 200,
                headers: { 'content-type': 'image/png' },
            })
        }

        const stopped = await restorePixivMissing({
            database: db,
            dataDir: workDir as string,
            albumId,
            target: 'original',
            fetchImpl,
            signal: controller.signal,
        })
        expect(requested).toHaveLength(1)
        expect(stopped.linked).toBe(1)
        expect(stopped.downloaded).toBe(1)
        expect(stopped.failed).toBe(0)

        // 未补齐的页仍挂着标记，下一次（不带取消）继续补完。
        expect(stopped.fileMissing).toBe(1)
        const resumed = await restorePixivMissing({
            database: db,
            dataDir: workDir as string,
            albumId,
            target: 'original',
            fetchImpl: async (url: string): Promise<Response> => {
                requested.push(url)
                return new Response(new Uint8Array(png), {
                    status: 200,
                    headers: { 'content-type': 'image/png' },
                })
            },
        })
        expect(requested).toHaveLength(2)
        // 第一页已在盘上，第二轮只补第二页：下载计 1，回填计 2。
        expect(resumed).toEqual({ works: 1, linked: 2, downloaded: 1, failed: 0, fileMissing: 0 })
    })
})
