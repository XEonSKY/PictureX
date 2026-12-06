import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../src/database/index.ts'
import type { ComputePool } from '../../src/jobs/compute-pool.ts'
import { TaskCenter } from '../../src/jobs/tasks.ts'
import type { AnalyzeAssetResult } from '../../src/media/analyze.ts'
import { analyzeAssets } from '../../src/media/analyze-task.ts'

const albumId = '0a1b2c3d4e5f'

/** 空分析结果，避免触碰缩略图缓存。 */
const emptyResult: AnalyzeAssetResult = {
    thumb: null,
    thumbSmall: null,
    phash: null,
    lqip: null,
    width: 0,
    height: 0,
    orientation: 1,
}

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时数据库并登记待分析资产。
 *
 * @returns 数据目录
 */
function setup(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-analyze-task-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    const insert = database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, added_at)
         VALUES (?, ?, ?, '7a3f91c2', ?, ?, ?, 'png', 'image/png', 'image', 1, 1)`,
    )
    for (const seq of [1, 2]) {
        const hex = seq.toString(16).padStart(8, '0')
        insert.run(albumId, seq, hex, `7a3f91c2-${albumId}-${hex}`, `0000/${hex}.png`, `${hex}.png`)
    }
    return workDir
}

/**
 * 构造伪计算线程池。
 *
 * @param run 分析实现
 * @returns 线程池替身
 */
function fakePool(run: () => Promise<AnalyzeAssetResult>): ComputePool {
    return { concurrency: 1, run } as unknown as ComputePool
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('资产分析任务终态竞态', () => {
    it('取消后不再执行分析，进度写入不抛错', async () => {
        const root = setup()
        const db = database!
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'analyze', albumId })
        center.start(task.id)
        center.cancel(task.id)
        let calls = 0

        const summary = await analyzeAssets({
            database: db,
            cacheRoot: root,
            mediaRoot: root,
            albumId,
            seqs: [1, 2],
            pool: fakePool(async () => {
                calls += 1
                return emptyResult
            }),
            taskCenter: center,
            taskId: task.id,
            signal: center.signal(task.id),
        })

        expect(summary).toMatchObject({ analyzed: 0, failed: 0, cancelled: true })
        expect(calls).toBe(0)
        expect(center.get(task.id)?.status).toBe('cancelled')
        expect(() => center.progress(task.id, 1, 2)).not.toThrow()
    })

    it('运行中取消后收敛为取消且不产生失败计数', async () => {
        const root = setup()
        const db = database!
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'analyze', albumId })
        center.start(task.id)
        let calls = 0

        const summary = await analyzeAssets({
            database: db,
            cacheRoot: root,
            mediaRoot: root,
            albumId,
            seqs: [1, 2],
            pool: fakePool(async () => {
                calls += 1
                if (calls === 1) {
                    center.cancel(task.id)
                    throw new Error('分析被取消')
                }
                return emptyResult
            }),
            taskCenter: center,
            taskId: task.id,
            signal: center.signal(task.id),
        })

        expect(summary).toMatchObject({ analyzed: 0, failed: 0, cancelled: true })
        expect(center.get(task.id)?.status).toBe('cancelled')
    })
})
