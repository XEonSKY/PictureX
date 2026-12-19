import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAllAlbumDatabases,
    createAlbumPackage,
} from '../../../../../src/main/engine/data/album/index.ts'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/engine/data/database'
import { TaskCenter } from '../../../../../src/main/engine/data/jobs/tasks'
import { readSequenceState } from '../../../../../src/main/engine/data/album'
import { acquireAlbumLock, readAlbumLock } from '../../../../../src/main/engine/data/locks'
import { runImport } from '../../../../../src/main/engine/data/import/service.ts'

/** 1×2 PNG，用于生成不同内容。 */
const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const deviceId = '7a3f91c2'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建相册、数据库与源目录。
 *
 * @param contents 源文件内容
 * @returns 相册根、媒体根、相册 ID 与源目录
 */
function setup(contents: string[]): {
    root: string
    dataDir: string
    mediaRoot: string
    albumId: string
    source: string
} {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-import-'))
    const root = join(workDir, 'album')
    const album = createAlbumPackage(root, { name: '旅行' })
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, ?, '旅行', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(album.manifest.id, root)
    const source = join(workDir, 'source')
    mkdirSync(source, { recursive: true })
    contents.forEach((content, index) => {
        writeFileSync(join(source, `img-${String(index)}.png`), content)
    })
    return {
        root,
        dataDir: album.dataDir,
        mediaRoot: album.mediaRootPath,
        albumId: album.manifest.id,
        source,
    }
}

/**
 * 统计相册资产数量。
 *
 * @param db 数据库
 * @param albumId 相册 ID
 * @returns 资产数量
 */
function assetCount(db: AppDatabase, albumId: string): number {
    const row = db
        .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ?')
        .get(albumId) as { total: number }
    return row.total
}

afterEach(() => {
    closeAllAlbumDatabases()
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        workDir = undefined
    }
})

describe('导入与断点恢复', () => {
    it('导入新文件并跳过重复内容', async () => {
        const env = setup([pngBase64, pngBase64, Buffer.from('different').toString('base64')])
        const db = database!

        const summary = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source, taskId: 'scan-task' },
        )

        expect(summary.total).toBe(3)
        expect(summary.imported).toBe(2)
        expect(summary.duplicated).toBe(1)
        expect(assetCount(db, env.albumId)).toBe(2)

        const again = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source, taskId: 'scan-task' },
        )
        expect(again.imported).toBe(2)
        expect(again.duplicated).toBe(1)
        expect(again.skipped).toBe(3)
        expect(assetCount(db, env.albumId)).toBe(2)
    })

    it('按源类型记录单文件与混合源', async () => {
        const env = setup([pngBase64, Buffer.from('other').toString('base64')])
        const db = database!
        const singleFile = join(workDir as string, 'single.png')
        writeFileSync(singleFile, Buffer.from(pngBase64, 'base64'))

        await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: singleFile, taskId: 'single-file-task' },
        )
        const single = db
            .prepare('SELECT source_type FROM import_tasks WHERE id = ?')
            .get('single-file-task') as { source_type: string }
        expect(single.source_type).toBe('file')

        await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source, sources: [singleFile], taskId: 'mixed-task' },
        )
        const mixed = db
            .prepare('SELECT source_type FROM import_tasks WHERE id = ?')
            .get('mixed-task') as { source_type: string }
        expect(mixed.source_type).toBe('mixed')
    })

    it('序号整批预留且并发下仍唯一', async () => {
        // 12 个内容互不相同的文件，强制走并发复制路径。
        const env = setup(
            Array.from({ length: 12 }, (_unused, index) => `content-${String(index)}`),
        )
        const db = database!

        const summary = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
                ioConcurrency: 4,
            },
            { sourceRoot: env.source },
        )

        expect(summary.imported).toBe(12)
        const seqs = (
            db
                .prepare('SELECT seq FROM assets WHERE album_id = ? ORDER BY seq')
                .all(env.albumId) as { seq: number }[]
        ).map((row) => row.seq)
        // 并发 worker 共享同一个预分配计数器，序号必须仍然连续且唯一。
        expect(new Set(seqs).size).toBe(12)
        expect(seqs).toEqual(Array.from({ length: 12 }, (_unused, index) => index + 1))

        // 整批只写一次 sequence.json，next 停在「起始 + 文件数」。
        const state = readSequenceState(env.dataDir)
        expect(state.next).toBe(13)
        // 复制用的临时目录不应残留文件；导入结束后连空目录也一并清掉。
        const scratch = join(env.dataDir, 'backup', 'tmp')
        expect(existsSync(scratch) ? readdirSync(scratch) : []).toHaveLength(0)
    })

    it('超过分批阈值的条目全部登记', async () => {
        // 1200 个文件跨越 500 行的分批边界，全部条目都必须落库。
        const env = setup(Array.from({ length: 1200 }, (_unused, index) => `bulk-${String(index)}`))
        const db = database!

        const summary = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source, taskId: 'bulk-task' },
        )

        expect(summary.total).toBe(1200)
        const registered = db
            .prepare('SELECT COUNT(*) AS total FROM import_items WHERE task_id = ?')
            .get('bulk-task') as { total: number }
        expect(registered.total).toBe(1200)
        const imported = db
            .prepare(
                "SELECT COUNT(*) AS total FROM import_items WHERE task_id = ? AND status = 'imported'",
            )
            .get('bulk-task') as { total: number }
        expect(imported.total).toBe(1200)
        // 1200 个文件在并行测试环境下会超过默认 5s，单独放宽本用例。
    }, 60_000)

    it('锁冲突时任务收尾为失败', async () => {
        const env = setup(['locked-content'])
        const db = database!
        const center = new TaskCenter({ database: db })
        const task = center.create({ id: 'locked-task', type: 'import', albumId: env.albumId })
        // 先由他人持有相册锁。
        acquireAlbumLock(db, env.albumId, {
            kind: 'import',
            taskId: 'other-task',
            pid: process.pid,
            now: Date.now(),
        })

        await expect(
            runImport(
                {
                    database: db,
                    dataDir: env.dataDir,
                    mediaRoot: env.mediaRoot,
                    albumId: env.albumId,
                    deviceId,
                    taskCenter: center,
                },
                { sourceRoot: env.source, taskId: task.id },
            ),
        ).rejects.toThrow()

        // 任务不能永久停在 running。
        expect(center.get(task.id)?.status).toBe('failed')
        const row = db.prepare('SELECT status FROM import_tasks WHERE id = ?').get(task.id) as {
            status: string
        }
        expect(row.status).toBe('failed')
        // 他人的锁不能被误删。
        expect(readAlbumLock(db, env.albumId)?.taskId).toBe('other-task')
    })

    it('内容相同文件只写入一次', async () => {
        const env = setup([pngBase64, pngBase64])
        const db = database!

        const summary = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source },
        )

        expect(summary.imported).toBe(1)
        expect(summary.duplicated).toBe(1)
        expect(assetCount(db, env.albumId)).toBe(1)
    })

    it('取消后释放导入锁并可续跑', async () => {
        const env = setup([pngBase64, Buffer.from('other').toString('base64')])
        const db = database!
        const controller = new AbortController()
        controller.abort()

        const cancelled = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source, taskId: 'resume-task', signal: controller.signal },
        )
        expect(cancelled.cancelled).toBe(true)
        expect(readAlbumLock(db, env.albumId)).toBeNull()

        const resumed = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
            },
            { sourceRoot: env.source, taskId: 'resume-task' },
        )
        expect(resumed.cancelled).toBe(false)
        expect(resumed.imported).toBe(2)
        expect(assetCount(db, env.albumId)).toBe(2)
        expect(readAlbumLock(db, env.albumId)).toBeNull()

        const rows = db
            .prepare('SELECT status, processed, imported, total FROM import_tasks WHERE id = ?')
            .get('resume-task')
        expect(rows).toMatchObject({ status: 'completed', imported: 2, total: 2 })
    })

    it('运行中取消落 cancelled 而非 failed', async () => {
        const env = setup([pngBase64, pngBase64, pngBase64])
        const db = database!
        const taskCenter = new TaskCenter({ database: db })
        const taskId = 'cancel-import'
        taskCenter.create({ id: taskId, type: 'import', albumId: env.albumId })
        let calls = 0

        const summary = await runImport(
            {
                database: db,
                dataDir: env.dataDir,
                mediaRoot: env.mediaRoot,
                albumId: env.albumId,
                deviceId,
                taskCenter,
                hash: async () => {
                    calls += 1
                    if (calls === 2) {
                        taskCenter.cancel(taskId)
                    }
                    return calls.toString(16).padStart(64, '0')
                },
            },
            { sourceRoot: env.source, taskId },
        )

        expect(summary.cancelled).toBe(true)
        expect(taskCenter.get(taskId)?.status).toBe('cancelled')
        const row = db.prepare('SELECT status FROM import_tasks WHERE id = ?').get(taskId) as {
            status: string
        }
        expect(row.status).toBe('cancelled')
        expect(readAlbumLock(db, env.albumId)).toBeNull()
    })
})
