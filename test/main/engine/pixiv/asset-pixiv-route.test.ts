import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import {
    createEngine,
    configVersion,
    defaultSettings,
    type Engine,
} from '../../../helpers/pixiv-engine.ts'

let engine: Engine | undefined
let database: AppDatabase | undefined
let dataDir: string | undefined

/**
 * 创建带示例数据的临时引擎，并另外打开同一个 app.db 以便直接写测试行。
 *
 * @returns 引擎实例与同一数据库
 */
async function createFixture(): Promise<{ created: Engine; db: AppDatabase; albumId: string }> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-asset-pixiv-'))
    writeFileSync(
        join(dataDir, 'config.json'),
        // 固定官方源，避免测试触发镜像探测。
        JSON.stringify({
            version: configVersion,
            dataDir: null,
            settings: { ...defaultSettings, hfMirrorMode: 'official' },
        }),
    )
    engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    database = openAppDatabase(join(dataDir, 'app.db'))
    const album = database.prepare('SELECT id FROM albums ORDER BY rowid ASC LIMIT 1').get() as {
        id: string
    }
    return { created: engine, db: database, albumId: album.id }
}

/**
 * 构造请求信封。
 *
 * @param path 路径
 * @param method 请求方法
 * @param body 请求体
 * @returns 信封
 */
function request(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
): {
    id: string
    method: 'GET' | 'POST'
    path: string
    params: Record<string, string>
    query: Record<string, string>
    body: unknown
} {
    return { id: 'req-1', method, path, params: {}, query: {}, body }
}

afterEach(() => {
    database?.close()
    database = undefined
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
})

describe('资产 Pixiv 作品路由', () => {
    it('返回本地缓存的作品信息与分页序号', async () => {
        const { created, db, albumId } = await createFixture()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 2, '123456', 1)
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
            '123456',
            '海边',
            '画师',
            '77',
            3,
            'https://img/square.jpg',
            JSON.stringify(['風景']),
            JSON.stringify(['风景']),
            JSON.stringify(['https://img/p0.jpg', 'https://img/p1.jpg', 'https://img/p2.jpg']),
            1,
            1_700_000_000_000,
            'ok',
            1_700_000_000_000,
        )

        const response = await created.handle(request(`/albums/${albumId}/assets/2/pixiv`))

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect(response.data).toEqual({
            work: {
                illustId: '123456',
                pageIndex: 2,
                pageCount: 3,
                pageUrls: ['https://img/p0.jpg', 'https://img/p1.jpg', 'https://img/p2.jpg'],
                title: '海边',
                userName: '画师',
                userId: '77',
                tags: ['風景'],
                translatedTags: ['风景'],
                isUgoira: true,
                status: 'ok',
                fetchedAt: 1_700_000_000_000,
                pages: [{ pageIndex: 2, seq: 2 }],
            },
        })
    })

    it('按 page_index 升序返回分P 到资产的映射', async () => {
        const { created, db, albumId } = await createFixture()
        const insertLink = db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        )
        insertLink.run(albumId, 7, '123456', 2)
        insertLink.run(albumId, 5, '123456', 0)
        insertLink.run(albumId, 6, '123456', 1)
        insertLink.run(albumId, 9, '999999', 0)
        db.prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at)
             VALUES ('123456', '海边', '画师', 3, 1)`,
        ).run()

        const response = await created.handle(request(`/albums/${albumId}/assets/5/pixiv`))

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect(response.data).toMatchObject({
            work: {
                illustId: '123456',
                pageIndex: 1,
                pages: [
                    { pageIndex: 1, seq: 5 },
                    { pageIndex: 2, seq: 6 },
                    { pageIndex: 3, seq: 7 },
                ],
            },
        })
    })

    it('没有 Pixiv 链接的资产返回空作品', async () => {
        const { created, albumId } = await createFixture()

        const response = await created.handle(request(`/albums/${albumId}/assets/5/pixiv`))

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect(response.data).toEqual({ work: null })
    })
})
describe('单作品 Pixiv 同步路由', () => {
    it('本地已有完整数据时不请求上游，直接返回本地作品', async () => {
        const { created, db, albumId } = await createFixture()
        // 种子资产的文件名能解析出作品号；这里只写本地缓存，不写 pixiv.json 凭据。
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        ).run(albumId, 1, '00000001', 0)
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?)`,
        ).run(
            '00000001',
            '本地作品',
            '画师',
            '77',
            1,
            'https://img/square.jpg',
            JSON.stringify(['cat']),
            JSON.stringify([]),
            JSON.stringify(['https://img/p0.jpg']),
            Date.now(),
            Date.now(),
        )

        const response = await created.handle(
            request(`/albums/${albumId}/assets/1/pixiv/sync`, 'POST', {}),
        )

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        expect(response.data).toMatchObject({
            work: { illustId: '00000001', title: '本地作品', pageUrls: ['https://img/p0.jpg'] },
        })
    })

    it('文件名没有作品号时返回 BAD_REQUEST', async () => {
        const { created, db, albumId } = await createFixture()
        db.prepare('UPDATE assets SET filename = ? WHERE album_id = ? AND seq = ?').run(
            'plain-photo.jpg',
            albumId,
            2,
        )

        const response = await created.handle(
            request(`/albums/${albumId}/assets/2/pixiv/sync`, 'POST', {}),
        )

        expect(response.ok).toBe(false)
        if (response.ok) {
            return
        }
        expect(response.error.code).toBe('BAD_REQUEST')
    })
})
