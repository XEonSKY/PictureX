/**
 * 进度事件测量回归：合并上报后事件与任务表写入次数不高于基线。
 *
 * 优化前基线：syncCached 55 条事件 / 104 次任务表写入；rateLimit 8 / 9；fill 8 / 10。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppDatabase } from '../../../helpers/pixiv-test-db'
import { openPixivDatabase as openAppDatabase } from '../../../helpers/pixiv-test-db'
import { TaskCenter, type TaskEvent } from '../../../../src/main/data/jobs/tasks.ts'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { syncAlbumPixiv } from '../../../../src/main/domain/pixiv/sync.ts'
import { fillMissingLibraryWorks } from '../../../../src/main/domain/pixiv/library-fill.ts'
import { AppError } from '../../../../src/renderer/contracts'

const albumId = '0123456789ab'
let dataDir = ''
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

/**
 * 创建临时数据库与凭据。
 *
 * @returns 应用数据库
 */
function createDb(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-measure-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    db.prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)').run(
        albumId,
        join(dataDir, 'album'),
        '测量相册',
        1,
    )
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return db
}

/**
 * 写入本地缓存完整且文件存在的待同步资产。
 *
 * @param db 应用数据库
 * @param count 资产数量
 * @returns 无
 */
function insertCached(db: AppDatabase, count: number): void {
    const albumRoot = join(dataDir, 'album')
    const insertAsset = db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertWork = db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?)`,
    )
    for (let index = 0; index < count; index += 1) {
        const seq = index + 1
        const hex = seq.toString(16).padStart(8, '0')
        const illustId = String(123_456 + index)
        const key = `photo_${String(index)}.jpg`
        insertAsset.run(
            albumId,
            seq,
            hex,
            '00000001',
            `00000001-${albumId}-${hex}`,
            key,
            `${illustId}_p0.jpg`,
            'jpg',
            'image/jpeg',
            'image',
            1000 + index,
        )
        mkdirSync(dirname(join(albumRoot, key)), { recursive: true })
        writeFileSync(join(albumRoot, key), 'x')
        insertWork.run(
            illustId,
            '本地标题',
            '本地作者',
            '77',
            1,
            `https://img/${illustId}_sq.jpg`,
            '["a"]',
            '[]',
            JSON.stringify([`https://img/${illustId}_p0.jpg`]),
            Date.now(),
            Date.now(),
        )
    }
}

/** 测量结果。 */
interface Metrics {
    statusEvents: number
    progressEvents: number
    totalEvents: number
    dbTaskWrites: number
    finalStatus: string
    finalProgress: number
    finalTotal: number
}

/**
 * 统计任务表写入次数。
 *
 * @param db 应用数据库
 * @param counter 写入计数
 * @returns 无
 */
function wrapDb(db: AppDatabase, counter: { writes: number }): void {
    const original = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
        if (/UPDATE tasks|INSERT INTO tasks|DELETE FROM tasks/.test(sql)) counter.writes += 1
        return original(sql)
    }) as typeof db.prepare
}

/**
 * 汇总事件与任务最终状态。
 *
 * @param events 事件列表
 * @param dbWrites 写入次数
 * @param taskId 任务 ID
 * @param db 应用数据库
 * @returns 测量指标
 */
function metrics(events: TaskEvent[], dbWrites: number, taskId: string, db: AppDatabase): Metrics {
    const final = db
        .prepare('SELECT status, progress, total FROM tasks WHERE id = ?')
        .get(taskId) as { status: string; progress: number; total: number }
    return {
        statusEvents: events.filter((event) => event.type === 'task.status').length,
        progressEvents: events.filter((event) => event.type === 'task.progress').length,
        totalEvents: events.length,
        dbTaskWrites: dbWrites,
        finalStatus: final.status,
        finalProgress: final.progress,
        finalTotal: final.total,
    }
}

/**
 * 测量缓存整批命中同步的事件与写入。
 *
 * @returns 测量指标
 */
async function measureSyncCached(): Promise<Metrics> {
    const db = createDb()
    insertCached(db, 50)
    const counter = { writes: 0 }
    wrapDb(db, counter)
    const events: TaskEvent[] = []
    let tick = 0
    const center = new TaskCenter({
        database: db,
        events: (event) => events.push(event),
        progressIntervalMs: 100,
        now: () => (tick += 40),
    })
    const task = center.create({ type: 'pixiv-sync', albumId })
    center.start(task.id)
    const signal = center.signal(task.id)
    await syncAlbumPixiv({
        database: db,
        dataDir,
        albumId,
        downloadMissingPages: false,
        signal,
        onProgress: (progress) => {
            center.reportProgress(task.id, progress.done, progress.total, progress.current)
        },
        clientFactory: () => ({
            illustDetail: async () => {
                throw new Error('不应请求')
            },
        }),
        waitIfPaused: () => center.waitIfPaused(task.id, signal),
    })
    center.complete(task.id, { ok: true })
    return metrics(events, counter.writes, task.id, db)
}

/**
 * 测量限流等待期间的事件与写入。
 *
 * @returns 测量指标与等待进度事件数
 */
async function measureRateLimit(): Promise<{ metrics: Metrics; waitEvents: number }> {
    const db = createDb()
    insertCached(db, 1)
    db.prepare('DELETE FROM pixiv_links').run()
    db.prepare('DELETE FROM pixiv_illusts').run()
    const counter = { writes: 0 }
    wrapDb(db, counter)
    const events: TaskEvent[] = []
    let tick = 0
    const center = new TaskCenter({
        database: db,
        events: (event) => events.push(event),
        progressIntervalMs: 100,
        now: () => (tick += 40),
    })
    const task = center.create({ type: 'pixiv-sync', albumId })
    center.start(task.id)
    const signal = center.signal(task.id)
    let calls = 0
    let waitEvents = 0
    await syncAlbumPixiv({
        database: db,
        dataDir,
        albumId,
        downloadMissingPages: false,
        signal,
        sleep: async () => true,
        onProgress: (progress) => {
            if (typeof progress.current === 'string' && progress.current.startsWith('限流等待')) {
                waitEvents += 1
            }
            center.reportProgress(task.id, progress.done, progress.total, progress.current)
        },
        clientFactory: () => ({
            illustDetail: async (id) => {
                calls += 1
                if (calls <= 3) {
                    throw new AppError('RATE_LIMITED', '上游限流')
                }
                return {
                    id,
                    title: 't',
                    userName: 'u',
                    userId: '77',
                    authorAvatarUrl: null,
                    pageCount: 1,
                    urls: [`https://img/${id}_p0.jpg`],
                    thumbUrl: null,
                    tags: ['a'],
                    translatedTags: [],
                    isUgoira: false,
                }
            },
        }),
        waitIfPaused: () => center.waitIfPaused(task.id, signal),
    })
    center.complete(task.id, { ok: true })
    return { metrics: metrics(events, counter.writes, task.id, db), waitEvents }
}

/**
 * 测量本地补齐任务的事件与写入。
 *
 * @returns 测量指标与进度序列
 */
async function measureFill(): Promise<{ metrics: Metrics; progress: number[] }> {
    const db = createDb()
    const insertWork = db.prepare(
        `INSERT INTO pixiv_illusts (id, title, user_name, page_count, updated_at, status, has_local_ever)
         VALUES (?, '', '', 1, ?, 'ok', 0)`,
    )
    for (let index = 0; index < 12; index += 1) insertWork.run(String(500 + index), 1000 + index)
    const counter = { writes: 0 }
    wrapDb(db, counter)
    const events: TaskEvent[] = []
    const progress: number[] = []
    let tick = 0
    const center = new TaskCenter({
        database: db,
        events: (event) => events.push(event),
        progressIntervalMs: 100,
        now: () => (tick += 40),
    })
    const task = center.create({ type: 'pixiv-fill', albumId })
    center.start(task.id)
    const signal = center.signal(task.id)
    await fillMissingLibraryWorks({
        database: db,
        dataDir,
        albumId,
        client: { illustDetail: async () => Promise.reject(new Error('不应调用')) },
        ugoiraToGif: true,
        bookmarkAfter: false,
        signal,
        waitIfPaused: () => center.waitIfPaused(task.id, signal),
        download: async (options) => {
            for (const id of options.illustIds) {
                db.prepare('UPDATE pixiv_illusts SET has_local_ever = 1 WHERE id = ?').run(id)
            }
            return {
                works: options.illustIds.length,
                pages: options.illustIds.length,
                failed: 0,
                failedIllustIds: [],
                bookmarked: 0,
                albumId,
                dir: null,
                partial: false,
                partialIllustIds: [],
                missingPages: 0,
            }
        },
        onProgress: (done, total, current) => {
            progress.push(done)
            center.reportProgress(task.id, done, total, current)
        },
    })
    center.complete(task.id, { ok: true })
    return { metrics: metrics(events, counter.writes, task.id, db), progress }
}

describe('进度事件节流合并', () => {
    it('缓存命中同步的事件与写入不高于优化前基线，完成到 100%', async () => {
        const result = await measureSyncCached()
        expect(result.totalEvents).toBeLessThanOrEqual(40)
        expect(result.dbTaskWrites).toBeLessThanOrEqual(40)
        expect(result.finalStatus).toBe('completed')
        expect(result.finalProgress).toBe(50)
        expect(result.finalTotal).toBe(50)
    })

    it('限流等待持续上报进度，不因节流丢事件', async () => {
        const { metrics: result, waitEvents } = await measureRateLimit()
        expect(waitEvents).toBe(3)
        expect(result.totalEvents).toBeLessThanOrEqual(8)
        expect(result.dbTaskWrites).toBeLessThanOrEqual(10)
        expect(result.finalStatus).toBe('completed')
        expect(result.finalProgress).toBe(1)
        expect(result.finalTotal).toBe(1)
    })

    it('本地补齐任务进度单调并收尾到总数', async () => {
        const { metrics: result, progress } = await measureFill()
        let previous = 0
        for (const done of progress) {
            expect(done).toBeGreaterThanOrEqual(previous)
            previous = done
        }
        expect(result.totalEvents).toBeLessThanOrEqual(12)
        expect(result.finalStatus).toBe('completed')
        expect(result.finalProgress).toBe(12)
        expect(result.finalTotal).toBe(12)
    })
})
