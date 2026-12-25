/**
 * Pixiv 本地只读路由的端到端回归：真实引擎走一遍同步，再用路由读回作品、作者、标签并导出。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForValue } from '../../../helpers/async'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { createEngine, type Engine } from '../../../helpers/pixiv-engine'
import { PixivClient, type PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { DatabaseSync } from 'node:sqlite'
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
    readonly current?: string | null
}

/**
 * 启动带示例数据的临时引擎。
 *
 * @returns 引擎实例
 */
async function createFixture(): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-query-'))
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
            return task.status !== 'running' && task.status !== 'pending' ? task : null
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
        urls: Array.from(
            { length: pageCount },
            (_item, index) => `https://img/${id}_p${String(index)}.jpg`,
        ),
        thumbUrl: `https://img/${id}_square.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

/**
 * 建相册、写入三张 `12345678_pN.jpg` 资产并保存凭据。
 *
 * @returns 相册 ID
 */
async function seedAlbum(): Promise<string> {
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
    for (let index = 0; index < 3; index += 1) {
        const seq = index + 1
        insertAsset.run(
            albumId,
            seq,
            seq.toString(16).padStart(8, '0'),
            '00000001',
            `00000001-${albumId}-${String(seq).padStart(8, '0')}`,
            `media/12345678_p${String(index)}.jpg`,
            `12345678_p${String(index)}.jpg`,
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

describe('Pixiv 本地查询路由', () => {
    it('同步后可通过路由读回作品、作者、标签并导出 zip', async () => {
        await seedAlbum()
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockImplementation(async (id: string) =>
            makeDetail(id),
        )

        // 批大小 2、共 3 个资产：必须分两批才能全部处理完。
        const started = await call<{ taskId: string }>('syncPixiv', {
            params: { albumId },
            body: { limit: 2, downloadMissingPages: false },
        })
        const task = await waitTask(started.taskId)
        expect(task).toMatchObject({ status: 'completed', progress: 3, total: 3 })
        expect(task.current).toBeNull()

        const works = await call<{
            items: {
                illustId: string
                localPages: number
                assetCount: number
                firstLocal?: { albumId: string; seq: number }
                coverThumbUrl: string | null
            }[]
            nextCursor: string | null
        }>('listPixivWorks', { query: { limit: '60' } })
        expect(works.items).toHaveLength(1)
        expect(works.items[0]).toMatchObject({
            illustId: '12345678',
            localPages: 3,
            assetCount: 3,
            firstLocal: { albumId, seq: 1 },
        })
        expect(works.nextCursor).toBeNull()
        // 封面用本地资产的 1024 档缩略图签名地址，不联网取原图。
        expect(works.items[0]!.coverThumbUrl).toContain('pxasset://')
        expect(works.items[0]!.coverThumbUrl).toContain('1024')

        const filtered = await call<{ items: unknown[] }>('listPixivWorks', {
            query: { search: '海边', sort: 'title' },
        })
        expect(filtered.items).toHaveLength(1)
        const empty = await call<{ items: unknown[] }>('listPixivWorks', {
            query: { authorId: '999' },
        })
        expect(empty.items).toHaveLength(0)

        const detail = await call<{
            illustId: string
            coverThumbUrl: string | null
            pages: { pageIndex: number; seq: number | null; albumId: string | null }[]
        }>('getPixivWork', { params: { illustId: '12345678' } })
        expect(detail.coverThumbUrl).toBe(works.items[0]!.coverThumbUrl)
        expect(detail.pages).toHaveLength(3)
        expect(detail.pages[1]).toMatchObject({ pageIndex: 2, seq: 2, albumId })

        const authors = await call<{ items: { userId: string; works: number }[] }>(
            'listPixivAuthors',
        )
        expect(authors.items).toEqual([expect.objectContaining({ userId: '77', works: 1 })])

        const tags = await call<{ items: { tag: string; works: number }[] }>('listPixivTags')
        // 标签聚合只统计原文标签，译名单独作为作品字段返回。
        expect(tags.items.map((item) => item.tag)).toEqual(['風景'])

        const exported = await call<{ path: string; works: number; bytes: number }>('exportPixiv', {
            body: {},
        })
        expect(exported).toMatchObject({ works: 1 })
        expect(exported.bytes).toBeGreaterThan(0)
        expect(exported.path.endsWith('.pixdb')).toBe(true)
        // 导出物是标准 SQLite：作品与本地映射必须真的在表里。
        const pixdb = new DatabaseSync(exported.path)
        try {
            const counts = pixdb.prepare("SELECT value FROM meta WHERE key = 'counts'").get() as {
                value: string
            }
            expect(JSON.parse(counts.value)).toMatchObject({
                pixiv_illusts: 1,
                pixiv_links: 3,
            })
            expect(
                pixdb.prepare('SELECT COUNT(*) AS total FROM pixiv_illusts').get(),
            ).toMatchObject({ total: 1 })
        } finally {
            pixdb.close()
        }

        const missing = await engine!.handle(
            commandRequest('getPixivWork', { id: 'r', params: { illustId: '99999999' } }),
        )
        expect(missing).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
    })
})
