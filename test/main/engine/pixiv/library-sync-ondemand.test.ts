/**
 * 资料库按需轻量更新：不创建任务、不进入任务中心，失败不改已有缓存。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppError, type EngineEvent, type TaskSummary } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { createEngine, type Engine } from '../../../helpers/pixiv-engine'
import { PixivClient, type PixivIllustDetail } from '../../../../src/main/domain/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { commandRequest } from '../../../helpers/command-request'

let dataDir: string | undefined
let engine: Engine | undefined
let database: AppDatabase | undefined
let events: EngineEvent[] = []

/**
 * 创建临时引擎并写入可用凭据。
 *
 * @returns 引擎实例
 */
async function createFixture(): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-library-ondemand-'))
    events = []
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        events: (event) => events.push(event),
    })
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return engine
}

/**
 * 调用引擎路由。
 *
 * @param command 命令名
 * @param input 请求参数
 * @returns 响应信封
 */
async function call(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
) {
    return engine!.handle(commandRequest(command, { id: 'r', ...input }))
}

/**
 * 构造插画详情。
 *
 * @param id 插画 ID
 * @returns 插画详情
 */
function makeDetail(id: string): PixivIllustDetail {
    return {
        id,
        title: '测试作品',
        userName: '画师',
        userId: '7',
        authorAvatarUrl: null,
        pageCount: 1,
        urls: [`https://img/${id}_p0.jpg`],
        thumbUrl: `https://img/${id}_sq.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

/**
 * 列出全部任务。
 *
 * @returns 任务列表
 */
async function listTasks(): Promise<TaskSummary[]> {
    const response = await call('listTasks', { query: { limit: '100' } })
    if (!response.ok) {
        throw new Error('listTasks failed')
    }
    return (response.data as { items: TaskSummary[] }).items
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
    events = []
})

describe('资料库按需轻量更新', () => {
    it('启动与读取作品列表都不会创建资料库同步任务或清空缓存', async () => {
        const current = await createFixture()
        database = openAppDatabase(join(dataDir as string, 'app.db'))
        database
            .prepare(
                `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, fetched_at, status, updated_at)
                 VALUES ('123', '旧缓存', '旧作者', '77', 1, 1000, 'ok', 1000)`,
            )
            .run()

        const response = await call('listPixivWorks', { query: {} })
        expect(response.ok).toBe(true)
        expect(await listTasks()).toEqual([])
        expect(
            events.some((event) => event.type === 'task.status' || event.type === 'task.progress'),
        ).toBe(false)
        expect(database.prepare('SELECT title FROM pixiv_illusts WHERE id = ?').get('123')).toEqual(
            { title: '旧缓存' },
        )
        expect(current).toBeDefined()
    })

    it('手动更新直接返回结果，不创建任务也不进任务中心', async () => {
        await createFixture()
        vi.spyOn(PixivClient.prototype, 'bookmarks').mockImplementation(
            async (_offset = 0, _limit = 30, restrict = 'public') => ({
                illusts: restrict === 'private' ? [] : [makeDetail('2001')],
                nextOffset: null,
            }),
        )

        const response = await call('syncPixivLibrary')
        expect(response.ok).toBe(true)
        if (response.ok) {
            expect(response.data).toMatchObject({
                synced: 1,
                skipped: 0,
                complete: true,
                stoppedEarly: false,
            })
        }
        expect(await listTasks()).toEqual([])
        expect(
            events.some((event) => event.type === 'task.status' || event.type === 'task.progress'),
        ).toBe(false)
        database = openAppDatabase(join(dataDir as string, 'app.db'))
        expect(
            database.prepare('SELECT title FROM pixiv_illusts WHERE id = ?').get('2001'),
        ).toEqual({ title: '测试作品' })
    })

    it('更新失败时保留已有缓存，不创建失败任务', async () => {
        await createFixture()
        database = openAppDatabase(join(dataDir as string, 'app.db'))
        database
            .prepare(
                `INSERT INTO pixiv_illusts (id, title, user_name, page_count, fetched_at, status, updated_at)
                 VALUES ('3001', '已有缓存', '已有作者', 1, 1000, 'ok', 1000)`,
            )
            .run()
        vi.spyOn(PixivClient.prototype, 'bookmarks').mockRejectedValue(
            new AppError('UNAVAILABLE', 'Pixiv 请求失败：HTTP 503'),
        )

        const response = await call('syncPixivLibrary')
        expect(response.ok).toBe(false)
        expect(await listTasks()).toEqual([])
        expect(
            database.prepare('SELECT title FROM pixiv_illusts WHERE id = ?').get('3001'),
        ).toEqual({ title: '已有缓存' })
    })
})
