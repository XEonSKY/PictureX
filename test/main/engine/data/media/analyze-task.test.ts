import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import type { ComputePool } from '../../../../../src/main/engine/data/jobs/compute-pool.ts'
import { TaskCenter } from '../../../../../src/main/engine/data/jobs/tasks.ts'
import type { AnalyzeAssetResult } from '../../../../../src/main/engine/data/media/analyze.ts'
import { analyzeAssets } from '../../../../../src/main/engine/data/media/analyze-task.ts'
import { listThumbEntries } from '../../../../../src/main/engine/data/media/thumbs/pack.ts'
import { thumbPackPath } from '../../../../../src/main/engine/data/media/thumbs/paths.ts'

const albumId = '0a1b2c3d4e5f'

/** 空分析结果，避免触碰缩略图缓存。 */
const emptyResult: AnalyzeAssetResult = {
    thumb: null,
    thumbSmall: null,
    phash: null,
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
function setup(assetCount = 2): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-analyze-task-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    const insert = database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, added_at)
         VALUES (?, ?, ?, '7a3f91c2', ?, ?, ?, 'png', 'image/png', 'image', 1, 1)`,
    )
    for (let seq = 1; seq <= assetCount; seq += 1) {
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

describe('资产分析跨资产批量落盘', () => {
    it('超过批次大小的资产全部分析后缩略图与 pHash 完整落库', async () => {
        const root = setup(70)
        const db = database!
        const thumb = new Uint8Array([1, 2, 3, 4, 5])
        const small = new Uint8Array([9, 8])
        const summary = await analyzeAssets({
            database: db,
            cacheRoot: root,
            mediaRoot: root,
            albumId,
            seqs: Array.from({ length: 70 }, (_unused, index) => index + 1),
            pool: {
                concurrency: 4,
                run: async () => ({
                    thumb,
                    thumbSmall: small,
                    phash: 'f0f0f0f0f0f0f0f0',
                    width: 400,
                    height: 300,
                    orientation: 1,
                }),
            } as unknown as ComputePool,
            reportProgress: false,
        })

        expect(summary).toEqual({ analyzed: 70, failed: 0, cancelled: false })
        const countBySize = (size: number): number =>
            (
                db
                    .prepare(
                        "SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND size = ? AND state = 'ready'",
                    )
                    .get(albumId, size) as { count: number }
            ).count
        expect(countBySize(256)).toBe(70)
        expect(countBySize(64)).toBe(70)
        expect((await listThumbEntries(thumbPackPath(root, 256))).length).toBe(70)
        expect((await listThumbEntries(thumbPackPath(root, 64))).length).toBe(70)
        const updated = db
            .prepare(
                'SELECT COUNT(*) AS count FROM assets WHERE album_id = ? AND phash IS NOT NULL',
            )
            .get(albumId) as { count: number }
        expect(updated.count).toBe(70)
    })

    it('取消时已完成但未攒满一批的结果在收尾统一落盘', async () => {
        const root = setup(5)
        const db = database!
        const controller = new AbortController()
        let calls = 0
        const summary = await analyzeAssets({
            database: db,
            cacheRoot: root,
            mediaRoot: root,
            albumId,
            seqs: [1, 2, 3, 4, 5],
            pool: {
                concurrency: 1,
                run: async () => {
                    calls += 1
                    if (calls === 2) {
                        controller.abort()
                    }
                    return {
                        thumb: new Uint8Array([calls]),
                        thumbSmall: new Uint8Array([calls, calls]),
                        phash: 'abc',
                        width: 10,
                        height: 10,
                        orientation: 1,
                    }
                },
            } as unknown as ComputePool,
            signal: controller.signal,
            reportProgress: false,
        })

        expect(summary).toEqual({ analyzed: 2, failed: 0, cancelled: true })
        expect(calls).toBe(2)
        const ready = db
            .prepare(
                "SELECT COUNT(*) AS count FROM thumbs.thumb_index WHERE album_id = ? AND size = 256 AND state = 'ready'",
            )
            .get(albumId) as { count: number }
        expect(ready.count).toBe(2)
    })
})
