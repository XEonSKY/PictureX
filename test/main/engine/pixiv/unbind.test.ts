/**
 * 相册解绑后的降级清理：只删该相册自己的关联与不再被任何相册引用的缓存，
 * 本地封面键被清空后查询层回退远程地址。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { createPixivImageCache } from '../../../../src/main/engine/pixiv/image-cache.ts'
import { cleanupUnlinkedAlbum } from '../../../../src/main/engine/pixiv/unbind.ts'

const firstAlbum = 'aaaaaaaaaaaa'
const secondAlbum = 'bbbbbbbbbbbb'
const thumbUrl = 'https://i.pximg.net/img-master/100_p0_square1200.jpg'

let dataDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 创建临时库与两个相册。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-unbind-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    for (const albumId of [firstAlbum, secondAlbum]) {
        db.prepare(
            'INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)',
        ).run(albumId, join(dataDir, albumId), albumId, 1)
    }
    return db
}

/**
 * 插入一件作品。
 *
 * @param db 数据库
 * @param id 作品号
 * @param thumb 封面地址
 * @returns 无
 */
function insertWork(db: AppDatabase, id: string, thumb: string): void {
    db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
        ) VALUES (?, '作品', '作者', '77', 1, ?, '[]', '[]', '[]', 0, 1000, 'ok', 1000)`,
    ).run(id, thumb)
}

/**
 * 登记关联。
 *
 * @param db 数据库
 * @param albumId 相册
 * @param seq 资产序号
 * @param illustId 作品号
 * @returns 无
 */
function link(db: AppDatabase, albumId: string, seq: number, illustId: string): void {
    db.prepare(
        'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, 0)',
    ).run(albumId, seq, illustId)
}

/**
 * 生成真实 PNG。
 *
 * @returns PNG 字节
 */
async function png(): Promise<Buffer> {
    return sharp({
        create: {
            width: 160,
            height: 160,
            channels: 3,
            background: { r: 30, g: 60, b: 90 },
        },
    })
        .png()
        .toBuffer()
}

describe('相册解绑清理', () => {
    it('孤儿作品的缩略图/封面缓存被删除，作者本地封面键回退远程', async () => {
        const db = createFixture()
        const dir = dataDir as string
        insertWork(db, '100', thumbUrl)
        link(db, firstAlbum, 1, '100')
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, cover_url,
                cover_local_key, cover_fetched_at)
             VALUES ('77', '作者', NULL, ?, NULL, 1000)`,
        ).run(thumbUrl)

        const bytes = await png()
        const cache = createPixivImageCache({
            dataDir: dir,
            fetchImpl: (async () =>
                new Response(new Uint8Array(bytes), {
                    headers: { 'content-type': 'image/png' },
                })) as unknown as typeof fetch,
        })
        await cache.ensure({ partition: 'thumb', url: thumbUrl })
        const cover = await cache.ensure({ partition: 'cover', url: thumbUrl })
        db.prepare(
            `UPDATE pixiv_authors SET cover_local_key = ?, cover_fetched_at = 1000
             WHERE user_id = '77'`,
        ).run(cover.cacheKey)
        expect(cache.probe('thumb', thumbUrl)).not.toBeNull()
        expect(cache.probe('cover', thumbUrl)).not.toBeNull()

        const result = await cleanupUnlinkedAlbum({ database: db, cache, albumId: firstAlbum })
        expect(result.links).toBe(1)
        expect(result.cacheEntries).toBeGreaterThan(0)
        expect(cache.probe('thumb', thumbUrl)).toBeNull()
        expect(cache.probe('cover', thumbUrl)).toBeNull()
        const author = db
            .prepare("SELECT cover_url, cover_local_key FROM pixiv_authors WHERE user_id = '77'")
            .get() as { cover_url: string; cover_local_key: string | null }
        // 远程地址保留，本地键清空：查询层会立即回退远程。
        expect(author.cover_url).toBe(thumbUrl)
        expect(author.cover_local_key).toBeNull()
        expect(
            db
                .prepare('SELECT COUNT(*) AS count FROM pixiv_links WHERE album_id = ?')
                .get(firstAlbum),
        ).toMatchObject({ count: 0 })
    })

    it('另一相册仍引用同一缩略图时保留缓存', async () => {
        const db = createFixture()
        const dir = dataDir as string
        insertWork(db, '100', thumbUrl)
        insertWork(db, '200', thumbUrl)
        link(db, firstAlbum, 1, '100')
        link(db, secondAlbum, 1, '200')
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, cover_url,
                cover_local_key, cover_fetched_at)
             VALUES ('77', '作者', NULL, ?, NULL, 1000)`,
        ).run(thumbUrl)

        const bytes = await png()
        const cache = createPixivImageCache({
            dataDir: dir,
            fetchImpl: (async () =>
                new Response(new Uint8Array(bytes), {
                    headers: { 'content-type': 'image/png' },
                })) as unknown as typeof fetch,
        })
        await cache.ensure({ partition: 'thumb', url: thumbUrl })
        const cover = await cache.ensure({ partition: 'cover', url: thumbUrl })
        db.prepare(
            `UPDATE pixiv_authors SET cover_local_key = ?, cover_fetched_at = 1000
             WHERE user_id = '77'`,
        ).run(cover.cacheKey)

        await cleanupUnlinkedAlbum({ database: db, cache, albumId: firstAlbum })
        expect(cache.probe('thumb', thumbUrl)).not.toBeNull()
        expect(cache.probe('cover', thumbUrl)).not.toBeNull()
        expect(
            db.prepare("SELECT cover_local_key FROM pixiv_authors WHERE user_id = '77'").get(),
        ).toMatchObject({ cover_local_key: cover.cacheKey })
    })
})
