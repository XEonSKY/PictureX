/**
 * 相册同步任务五态与进度实时性：运行、暂停、限流等待、完成、失败。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForValue, waitUntil } from '../../../helpers/async'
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
let albumId = ''
let events: EngineEvent[] = []

/**
 * 构造插画详情。
 *
 * @param id 插画 ID
 * @returns 插画详情
 */
function makeDetail(id: string): PixivIllustDetail {
    return {
        id,
        title: '测试',
        userName: '画师',
        userId: '77',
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
 * 调用引擎路由。
 *
 * @param command 命令名
 * @param input 参数
 * @returns 响应信封
 */
async function call(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
) {
    return engine!.handle(commandRequest(command, { id: 'r', ...input }))
}

/**
 * 创建带 1 个 Pixiv 命名资产的临时引擎与相册。
 *
 * @returns 无
 */
async function createFixture(): Promise<void> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-sync-states-'))
    events = []
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        events: (event) => events.push(event),
    })
    const album = await call('createAlbum', { body: { name: '状态相册' } })
    if (!album.ok) {
        throw new Error('创建相册失败')
    }
    albumId = (album.data as { id: string }).id
    database = openAppDatabase(join(dataDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at)
             VALUES (?, 1, '00000001', '00000001', ?, 'media/12345678_p0.jpg', '12345678_p0.jpg',
                'jpg', 'image/jpeg', 'image', 1000)`,
        )
        .run(albumId, `00000001-${albumId}-00000001`)
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
}

/**
 * 读取任务。
 *
 * @param taskId 任务 ID
 * @returns 任务摘要
 */
async function getTask(taskId: string): Promise<TaskSummary> {
    const response = await call('getTask', { params: { taskId } })
    if (!response.ok) {
        throw new Error('读取任务失败')
    }
    return response.data as TaskSummary
}

/**
 * 等待任务进入终态。
 *
 * @param taskId 任务 ID
 * @returns 终态任务摘要
 */
async function waitTaskEnd(taskId: string): Promise<TaskSummary> {
    return waitForValue(
        async () => {
            const task = await getTask(taskId)
            return task.status === 'completed' ||
                task.status === 'failed' ||
                task.status === 'cancelled'
                ? task
                : null
        },
        { timeoutMs: 15_000, message: '等待任务结束超时' },
    )
}

/**
 * 断言同一任务的进度事件单调不回退且收尾进度等于总数。
 *
 * @param taskId 任务 ID
 * @param totalProgress 期望完成数
 * @returns 无
 */
function expectMonotonicProgress(taskId: string, totalProgress: number): void {
    const progressEvents = events.filter(
        (event): event is Extract<EngineEvent, { type: 'task.progress' }> =>
            event.type === 'task.progress' && event.taskId === taskId,
    )
    expect(progressEvents.length).toBeGreaterThan(0)
    let done = 0
    let total = 0
    for (const event of progressEvents) {
        expect(event.completed).toBeGreaterThanOrEqual(done)
        expect(event.total).toBeGreaterThanOrEqual(total)
        expect(event.completed).toBeLessThanOrEqual(Math.max(event.total, event.completed))
        done = event.completed
        total = event.total
    }
    const finalStatus = events.find(
        (event): event is Extract<EngineEvent, { type: 'task.status' }> =>
            event.type === 'task.status' && event.taskId === taskId && event.status === 'completed',
    )
    expect(finalStatus).toBeDefined()
    expect(done).toBe(totalProgress)
    expect(total).toBe(totalProgress)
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
    events = []
})

describe('相册同步任务五态进度', () => {
    it('运行、暂停、恢复与完成状态实时上报，进度单调并到 100%', async () => {
        await createFixture()
        let release: (() => void) | undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        let detailCalls = 0
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockImplementation(async (id: string) => {
            detailCalls += 1
            await gate
            return makeDetail(id)
        })

        const started = await call('syncPixiv', {
            params: { albumId },
            body: { limit: 100, downloadMissingPages: false },
        })
        expect(started.ok).toBe(true)
        if (!started.ok) {
            return
        }
        const taskId = (started.data as { taskId: string }).taskId
        await waitUntil(() => detailCalls > 0)
        const running = await getTask(taskId)
        expect(running.status).toBe('running')
        expect(
            events.some(
                (event) =>
                    event.type === 'task.status' &&
                    event.taskId === taskId &&
                    event.status === 'running',
            ),
        ).toBe(true)

        await call('pauseTask', { params: { taskId }, body: {} })
        const paused = await getTask(taskId)
        expect(paused.status).toBe('paused')
        expect(
            events.some(
                (event) =>
                    event.type === 'task.status' &&
                    event.taskId === taskId &&
                    event.status === 'paused',
            ),
        ).toBe(true)

        await call('resumeTask', { params: { taskId }, body: {} })
        release?.()
        const finished = await waitTaskEnd(taskId)
        expect(finished.status).toBe('completed')
        expect(finished.progress).toBe(1)
        expect(finished.total).toBe(1)
        expectMonotonicProgress(taskId, 1)
    })

    it('限流等待期间持续上报进度，完成后到 100%', async () => {
        await createFixture()
        let calls = 0
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockImplementation(async (id: string) => {
            calls += 1
            if (calls <= 2) {
                throw new AppError('RATE_LIMITED', '上游限流')
            }
            return makeDetail(id)
        })

        const started = await call('syncPixiv', {
            params: { albumId },
            body: { limit: 100, downloadMissingPages: false },
        })
        expect(started.ok).toBe(true)
        if (!started.ok) {
            return
        }
        const taskId = (started.data as { taskId: string }).taskId
        await waitUntil(() =>
            events.some(
                (event) =>
                    event.type === 'task.progress' &&
                    event.taskId === taskId &&
                    typeof event.current === 'string' &&
                    event.current.startsWith('限流等待'),
            ),
        )
        // 限流等待中任务仍处于运行态，进度保持不变且持续有事件。
        expect((await getTask(taskId)).status).toBe('running')
        expect(
            events.some(
                (event) =>
                    event.type === 'task.progress' &&
                    event.taskId === taskId &&
                    typeof event.current === 'string' &&
                    event.current.startsWith('限流等待'),
            ),
        ).toBe(true)
        const finished = await waitTaskEnd(taskId)
        expect(finished.status).toBe('completed')
        expect(finished.progress).toBe(1)
        expect(finished.total).toBe(1)
        expectMonotonicProgress(taskId, 1)
    })

    it('认证失效时任务落到失败状态并实时上报', async () => {
        await createFixture()
        vi.spyOn(PixivClient.prototype, 'illustDetail').mockRejectedValue(
            new AppError('UNAUTHORIZED', 'Pixiv 登录已失效，请重新登录'),
        )
        const started = await call('syncPixiv', {
            params: { albumId },
            body: { limit: 100, downloadMissingPages: false },
        })
        expect(started.ok).toBe(true)
        if (!started.ok) {
            return
        }
        const taskId = (started.data as { taskId: string }).taskId
        const finished = await waitTaskEnd(taskId)
        expect(finished.status).toBe('failed')
        expect(finished.errorCode).toBe('PIXIV_AUTH_REQUIRED')
        expect(
            events.some(
                (event) =>
                    event.type === 'task.status' &&
                    event.taskId === taskId &&
                    event.status === 'failed',
            ),
        ).toBe(true)
    })
})
