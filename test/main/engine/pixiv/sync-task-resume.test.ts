/**
 * 中断任务自动续跑：任务中心允许 interrupted 重新 start，同步从检查点继续。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskSummary } from '../../../../src/renderer/contracts'
import { TaskCenter } from '../../../../src/main/engine/data/jobs/tasks'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import type { PixivIllustDetail } from '../../../../src/main/engine/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/engine/pixiv/credentials.ts'
import { syncAlbumPixiv } from '../../../../src/main/engine/pixiv/sync.ts'

/** 测试相册 ID。 */
const albumId = '0123456789ab'

let dataDir: string | undefined
let database: AppDatabase | undefined
let taskCenter: TaskCenter | undefined

/**
 * 构造插画详情。
 *
 * @param id 插画 ID
 * @returns 插画详情
 */
function makeDetail(id: string): PixivIllustDetail {
    return {
        id,
        title: '续跑测试',
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount: 1,
        urls: [`https://img/${id}_p0.jpg`],
        thumbUrl: `https://img/${id}_square.jpg`,
        tags: ['風景'],
        translatedTags: ['风景'],
        isUgoira: false,
    }
}

/**
 * 创建临时数据库与 10 个待同步资产，并预置「前 5 条已处理」的恢复检查点。
 *
 * @returns 应用数据库
 */
function createFixture(): AppDatabase {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-task-resume-'))
    const db = openAppDatabase(join(dataDir, 'app.db'))
    database = db
    db.prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)').run(
        albumId,
        join(dataDir, 'album'),
        '续跑相册',
        1,
    )
    const insertAsset = db.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (let seq = 1; seq <= 10; seq += 1) {
        const hex = seq.toString(16).padStart(8, '0')
        insertAsset.run(
            albumId,
            seq,
            hex,
            '00000001',
            `00000001-${albumId}-${hex}`,
            `media/${String(800000 + seq)}.jpg`,
            `${String(800000 + seq)}.jpg`,
            'jpg',
            'image/jpeg',
            'image',
            1000 + seq,
        )
    }
    // 上一次运行处理到 seq=6（含）：重启后只应继续 5..1。
    db.prepare(
        `INSERT INTO pixiv_sync_checkpoints (album_id, added_at, seq, updated_at)
         VALUES (?, ?, ?, ?)`,
    ).run(albumId, 1006, 6, Date.now())
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return db
}

afterEach(() => {
    taskCenter?.close()
    taskCenter = undefined
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('Pixiv 同步中断任务续跑', () => {
    it('interrupted 任务重新 start 后由检查点继续，不重跑已处理条目', async () => {
        const db = createFixture()
        const center = new TaskCenter({ database: db })
        taskCenter = center
        const task = center.create({
            type: 'pixiv-sync',
            albumId,
            payload: { limit: 3, downloadMissingPages: false },
        })
        // 模拟进程重启：recover 把运行中的任务标记为 interrupted。
        center.start(task.id)
        center.recover()
        const interrupted = center.list({ status: 'interrupted', limit: 10 }).items
        expect(interrupted.map((item) => item.id)).toContain(task.id)

        const requested: string[] = []
        const running: Promise<void>[] = []
        let startedStatus = ''
        // 与模块 registerTaskLauncher 的语义一致：引擎按类型取出 launcher(task) 调用。
        const launchers = new Map<string, (value: TaskSummary) => void>()
        launchers.set('pixiv-sync', (value) => {
            startedStatus = center.start(value.id).status
            running.push(
                (async () => {
                    const signal = center.signal(value.id)
                    try {
                        const result = await syncAlbumPixiv({
                            database: db,
                            dataDir: dataDir as string,
                            albumId,
                            limit: 3,
                            downloadMissingPages: false,
                            signal,
                            onProgress: (progress) => {
                                center.progress(value.id, progress.done, progress.total)
                            },
                            clientFactory: () => ({
                                illustDetail: async (id) => {
                                    requested.push(id)
                                    return makeDetail(id)
                                },
                            }),
                        })
                        if (signal.aborted) {
                            center.cancel(value.id)
                        } else {
                            center.complete(value.id, result)
                        }
                    } catch {
                        center.fail(value.id, 'PIXIV_SYNC_FAILED')
                    }
                })(),
            )
        })

        const launcher = launchers.get('pixiv-sync')
        expect(launcher).toBeTypeOf('function')
        launcher?.(interrupted[0] as TaskSummary)
        await Promise.all(running)

        // 任务中心允许 interrupted → running，不会被终态检查挡住。
        expect(startedStatus).toBe('running')
        // 只请求断点之后的 5 条，且按 added_at DESC, seq DESC 顺序。
        expect(requested).toEqual(['800005', '800004', '800003', '800002', '800001'])
        const settled = center.get(task.id)
        expect(settled?.status).toBe('completed')
        expect(settled?.progress).toBe(5)
        expect(settled?.total).toBe(5)
        expect(
            db
                .prepare('SELECT COUNT(*) AS n FROM pixiv_sync_checkpoints WHERE album_id = ?')
                .get(albumId),
        ).toEqual({ n: 0 })
    })
})
