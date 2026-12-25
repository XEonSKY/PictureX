/**
 * Pixiv 相册同步的端到端回归：真实引擎 + 真实 app.db，只把上游详情请求替换为桩。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForValue, waitUntil } from '../../../helpers/async'
import { AppError } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { createEngine, type Engine } from '../../../helpers/pixiv-engine'
import { PixivClient, type PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { commandRequest } from '../../../helpers/command-request'

/** 测试相册 ID（由路由创建后回填）。 */
let albumId = ''
let dataDir: string | undefined
let engine: Engine | undefined
let database: AppDatabase | undefined

/** 任务摘要子集。 */
interface TaskLike {
    readonly status: string
    readonly progress: number
    readonly total: number
    readonly result: {
        linked: number
        missing: number
        failed: number
        fromCache: number
        fetched: number
        downloaded: number
        downloadFailed: number
    } | null
}

/**
 * 启动带示例数据的临时引擎。
 *
 * @returns 引擎实例
 */
async function createFixture(): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-regression-'))
    engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    return engine
}

/**
 * 调用引擎路由，失败时抛错。
 *
 * @param command 命令名
 * @param input 参数、查询与请求体
 * @returns 响应数据
 */
async function call<T>(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
    const response = await engine!.handle(commandRequest(command, { id: 'r', ...input }))
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data as T
}

/**
 * 轮询等待任务结束。
 *
 * @param taskId 任务 ID
 * @returns 任务摘要
 */
async function waitTask(taskId: string): Promise<TaskLike> {
    return waitForValue(
        async () => {
            const task = await call<TaskLike>('getTask', { params: { taskId } })
            const done =
                task.status === 'completed' ||
                task.status === 'failed' ||
                task.status === 'cancelled'
            return done ? task : null
        },
        { timeoutMs: 20_000, message: '任务超时' },
    )
}

/**
 * 构造插画详情。
 *
 * @param id 插画 ID
 * @param pageCount 页数
 * @returns 插画详情
 */
function makeDetail(id: string, pageCount = 3): PixivIllustDetail {
    return {
        id,
        title: '海边',
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount,
        urls: Array.from({ length: pageCount }, (_, index) => `https://img/${id}_p${index}.jpg`),
        thumbUrl: `https://img/${id}_square.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

/**
 * 建相册并写入若干 `12345678_pN.jpg` 形态的资产行。
 *
 * @param count 资产数量
 * @returns 相册 ID
 */
async function seedAlbum(count: number): Promise<string> {
    await createFixture()
    const album = await call<{ id: string }>('createAlbum', { body: { name: 'Pixiv 相册' } })
    albumId = album.id
    database = openAppDatabase(join(dataDir as string, 'app.db'))
    const insertAsset = database.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (let index = 0; index < count; index += 1) {
        const seq = index + 1
        insertAsset.run(
            albumId,
            seq,
            seq.toString(16).padStart(8, '0'),
            '00000001',
            `00000001-${albumId}-${String(seq).padStart(8, '0')}`,
            `media/12345678_p${index}.jpg`,
            `12345678_p${index}.jpg`,
            'jpg',
            'image/jpeg',
            'image',
            1000 + index,
        )
    }
    savePixivCredentials(dataDir as string, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return albumId
}

afterEach(() => {
    vi.restoreAllMocks()
    database?.close()
    database = undefined
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
    albumId = ''
})

describe('Pixiv 相册同步端到端', () => {
    it('首次同步写入链接与作品缓存，并可被只读路由读回', async () => {
        await seedAlbum(3)
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockImplementation(async (id: string) =>
            makeDetail(id),
        )

        const started = await call<{ taskId: string }>('syncPixiv', {
            params: { albumId },
            body: { limit: 100, downloadMissingPages: false },
        })
        const task = await waitTask(started.taskId)
        expect(task.status).toBe('completed')
        // 任务行必须写出总数，界面才能显示 done / total 而不是「0 / 未知」。
        expect(task.total).toBe(3)
        expect(task.progress).toBe(3)
        expect(task.result).toEqual({
            linked: 3,
            missing: 0,
            failed: 0,
            authorsLinked: 0,
            fromCache: 0,
            fetched: 1,
            skipped: 0,
            fileMissing: 0,
            downloaded: 0,
            downloadFailed: 0,
        })

        const links = database!
            .prepare('SELECT asset_seq, illust_id, page_index FROM pixiv_links ORDER BY asset_seq')
            .all() as unknown as {
            asset_seq: number
            illust_id: string
            page_index: number
        }[]
        expect(links).toHaveLength(3)
        expect(links.map((link) => link.page_index)).toEqual([0, 1, 2])
        const work = database!
            .prepare('SELECT title, tags_json, page_urls_json FROM pixiv_illusts WHERE id = ?')
            .get('12345678') as { title: string; tags_json: string; page_urls_json: string }
        expect(work.title).toBe('海边')
        expect(JSON.parse(work.page_urls_json)).toHaveLength(3)

        const response = await call<{
            work: {
                illustId: string
                pageIndex: number
                pages: { pageIndex: number; seq: number }[]
            }
        }>('getAssetPixiv', { params: { albumId, seq: '2' } })
        expect(response.work.illustId).toBe('12345678')
        expect(response.work.pageIndex).toBe(2)
        expect(response.work.pages).toEqual([
            { pageIndex: 1, seq: 1 },
            { pageIndex: 2, seq: 2 },
            { pageIndex: 3, seq: 3 },
        ])
    })

    it('真实客户端按上游 meta_pages 解析分P 地址', async () => {
        await seedAlbum(1)
        const payload = {
            illust: {
                id: '12345678',
                title: '海边',
                type: 'illust',
                user: { id: '77', name: '画师' },
                page_count: 2,
                image_urls: { square_medium: 'https://i.pximg.net/square.jpg' },
                meta_pages: [
                    { image_urls: { original: 'https://i.pximg.net/p0.jpg' } },
                    { image_urls: { original: 'https://i.pximg.net/p1.jpg' } },
                ],
                tags: [{ name: '風景', translated_name: '风景' }],
            },
        }
        const fetchStub = vi.fn(
            async () =>
                new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
        )
        vi.stubGlobal('fetch', fetchStub)
        try {
            const started = await call<{ taskId: string }>('syncPixiv', {
                params: { albumId },
                body: { limit: 100, downloadMissingPages: false },
            })
            const task = await waitTask(started.taskId)
            expect(task.status).toBe('completed')
            expect(task.result).toEqual({
                linked: 1,
                missing: 0,
                failed: 0,
                authorsLinked: 0,
                fromCache: 0,
                fetched: 1,
                skipped: 0,
                fileMissing: 0,
                downloaded: 0,
                downloadFailed: 0,
            })
        } finally {
            vi.unstubAllGlobals()
        }

        const work = database!
            .prepare('SELECT page_urls_json FROM pixiv_illusts WHERE id = ?')
            .get('12345678') as { page_urls_json: string }
        expect(JSON.parse(work.page_urls_json)).toEqual([
            'https://i.pximg.net/p0.jpg',
            'https://i.pximg.net/p1.jpg',
        ])
    })

    it('单页作品用 meta_single_page 解析原图地址，不会永远停在待同步', async () => {
        await seedAlbum(1)
        const payload = {
            illust: {
                id: '12345678',
                title: '单页',
                type: 'illust',
                user: { id: '77', name: '画师' },
                page_count: 1,
                image_urls: { square_medium: 'https://i.pximg.net/square.jpg' },
                meta_pages: [],
                meta_single_page: { original_image_url: 'https://i.pximg.net/single.jpg' },
                tags: [{ name: '風景', translated_name: '风景' }],
            },
        }
        const fetchStub = vi.fn(
            async () =>
                new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                }),
        )
        vi.stubGlobal('fetch', fetchStub)
        let firstResult: TaskLike | null = null
        try {
            const started = await call<{ taskId: string }>('syncPixiv', {
                params: { albumId },
                body: { limit: 100, downloadMissingPages: false },
            })
            firstResult = await waitTask(started.taskId)
        } finally {
            vi.unstubAllGlobals()
        }
        expect(firstResult.status).toBe('completed')
        expect(firstResult.result?.fetched).toBe(1)

        const work = database!
            .prepare('SELECT page_urls_json FROM pixiv_illusts WHERE id = ?')
            .get('12345678') as { page_urls_json: string }
        expect(JSON.parse(work.page_urls_json)).toEqual(['https://i.pximg.net/single.jpg'])

        // 第二轮不该再有待同步资产：单页作品写回 [] 会让它每轮都被重新拉取。
        const second = await call<{ taskId: string }>('syncPixiv', {
            params: { albumId },
            body: { limit: 100, downloadMissingPages: false },
        })
        const secondTask = await waitTask(second.taskId)
        expect(secondTask.total).toBe(0)
        expect(secondTask.result?.fetched).toBe(0)
    })

    it('单页作品的旧缓存（page_urls 为空）直接补链接，不再请求上游', async () => {
        await seedAlbum(1)
        const now = Date.now()
        database!
            .prepare(
                `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count,
                    tags_json, page_urls_json, updated_at, fetched_at)
                 VALUES ('12345678', '单页', '画师', '77', 1, '["風景"]', '[]', ?, ?)`,
            )
            .run(now, now)
        const detail = vi.spyOn(PixivClient.prototype, 'illustDetail')

        const started = await call<{ taskId: string }>('syncPixiv', {
            params: { albumId },
            body: { limit: 100, downloadMissingPages: false },
        })
        const task = await waitTask(started.taskId)

        expect(task.status).toBe('completed')
        expect(task.result?.linked).toBe(1)
        expect(task.result?.fetched).toBe(0)
        expect(detail).not.toHaveBeenCalled()
        const link = database!
            .prepare('SELECT illust_id FROM pixiv_links WHERE album_id = ? AND asset_seq = 1')
            .get(albumId)
        expect(link).toEqual({ illust_id: '12345678' })
    })

    it('3 个资产（其中 1 个上游 404）跑完后落 completed，总数与计数正确', async () => {
        await seedAlbum(3)
        // 三个资产属于三件不同作品，其中第二件在上游已删除。
        database!
            .prepare(
                `UPDATE assets SET filename = ?
                 WHERE album_id = ? AND seq = ?`,
            )
            .run('11111111_p0.jpg', albumId, 1)
        database!
            .prepare(
                `UPDATE assets SET filename = ?
                 WHERE album_id = ? AND seq = ?`,
            )
            .run('22222222_p0.jpg', albumId, 2)
        database!
            .prepare(
                `UPDATE assets SET filename = ?
                 WHERE album_id = ? AND seq = ?`,
            )
            .run('33333333_p0.jpg', albumId, 3)
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockImplementation(async (id: string) => {
            if (id === '22222222') {
                throw new AppError('NOT_FOUND', 'Pixiv 作品不存在或已删除')
            }
            return makeDetail(id, 1)
        })

        const started = await call<{ taskId: string }>('syncPixiv', {
            params: { albumId },
            body: { limit: 100 },
        })
        const task = await waitTask(started.taskId)

        expect(task.status).toBe('completed')
        expect(task.total).toBe(3)
        expect(task.progress).toBe(3)
        expect(task.result).toMatchObject({ linked: 2, missing: 1, failed: 0 })
    })

    it('取消后任务落到 cancelled，不会停在运行中', async () => {
        await seedAlbum(3)
        let detailCalls = 0
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockImplementation(async (id: string) => {
            detailCalls += 1
            await new Promise((resolve) => setTimeout(resolve, 60))
            return makeDetail(id, 1)
        })

        const started = await call<{ taskId: string }>('syncPixiv', {
            params: { albumId },
            body: { limit: 100 },
        })
        // 等上游详情请求真正发出（任务在途），再取消。
        await waitUntil(() => detailCalls > 0)
        await call('cancelTask', { params: { taskId: started.taskId }, body: {} })
        const task = await waitTask(started.taskId)

        expect(task.status).toBe('cancelled')
    })
})
