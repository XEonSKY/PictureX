/**
 * 分析任务中断后的续跑回归测试：取消或导入记录被清理后，「重试 / 开始分析」
 * 仍应按相册待分析状态补齐剩余资产，而不是直接以 0 条结束。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { waitForValue } from '../../../../helpers/async'
import { createEngine, type Engine } from '../../../../../src/main/bootstrap/index.ts'
import { commandRequest } from '../../../../helpers/command-request'

let engine: Engine | undefined
let root: string | undefined

afterEach(() => {
    engine?.close()
    engine = undefined
    if (root && existsSync(root)) {
        rmSync(root, { recursive: true, force: true })
        root = undefined
    }
})

/** 任务摘要子集，测试只关心状态与结果。 */
interface TaskRow {
    readonly id: string
    readonly type: string
    readonly status: string
    readonly progress: number
    readonly total: number
    readonly result: { analyzed?: number; failed?: number } | null
}

/**
 * 调用引擎路由。
 *
 * @param command 命令名
 * @param input 参数、查询与请求体
 * @returns 响应数据
 */
async function call(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
): Promise<unknown> {
    const response = await engine!.handle(commandRequest(command, { id: 'r', ...input }))
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data
}

/**
 * 建库、建相册并导入三张图片，返回相册 ID 与导入任务 ID。
 *
 * @returns 上下文
 */
async function importAlbum(): Promise<{ albumId: string; importTaskId: string; dataDir: string }> {
    root = mkdtempSync(join(tmpdir(), 'picturex-analyze-resume-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const albumRoot = join(root, 'album')
    mkdirSync(albumRoot, { recursive: true })
    const album = (await call('createAlbum', { body: { name: '续跑', rootPath: albumRoot } })) as {
        id: string
    }
    const source = join(root, 'source')
    mkdirSync(source, { recursive: true })
    for (let index = 0; index < 3; index += 1) {
        await sharp({
            create: {
                width: 640,
                height: 480,
                channels: 3,
                background: { r: 30 + index * 40, g: 80, b: 140 },
            },
        })
            .jpeg()
            .toFile(join(source, 'img-' + String(index) + '.jpg'))
    }
    await call('startImport', { body: { albumId: album.id, sourceRoot: source } })
    const tasks = async () =>
        (await call('listTasks', { query: { albumId: album.id, limit: '50' } })) as {
            items: TaskRow[]
        }
    const done = await waitForValue(async () => {
        const page = await tasks()
        const analyze = page.items.find((item) => item.type === 'analyze')
        const imported = page.items.find((item) => item.type === 'import')
        if (
            analyze &&
            analyze.status === 'completed' &&
            imported &&
            imported.status === 'completed'
        ) {
            return { imported }
        }
        return null
    })
    return { albumId: album.id, importTaskId: done.imported.id, dataDir }
}

describe('分析任务续跑', () => {
    it('导入记录被清理后，重试仍补齐剩余资产', async () => {
        const { albumId, importTaskId } = await importAlbum()
        // 模拟“分析到一半被终止”：清掉缩略图与 pHash，再删掉导入任务记录。
        await call('purgeThumbnails', { params: { albumId } })
        await call('deleteTask', { params: { taskId: importTaskId } })
        const created = (await call('startAlbumAnalyze', { params: { albumId } })) as {
            taskId: string | null
            pending: number
        }
        expect(created.pending).toBeGreaterThan(0)
        expect(created.taskId).not.toBeNull()
        const finished = await waitForValue(async () => {
            const page = (await call('listTasks', {
                query: { albumId, limit: '50' },
            })) as {
                items: TaskRow[]
            }
            const task = page.items.find((item) => item.id === created.taskId)
            return task && task.status !== 'running' && task.status !== 'pending' ? task : null
        })
        expect(finished?.status).toBe('completed')
        expect(finished?.result?.analyzed).toBe(3)
    })

    it('取消的分析任务走重试路由也能补跑剩余资产', async () => {
        const { albumId, importTaskId, dataDir } = await importAlbum()
        await call('purgeThumbnails', { params: { albumId } })
        await call('deleteTask', { params: { taskId: importTaskId } })
        // 直接登记一条“已取消”的分析任务，走与界面相同的重试路由。
        const cancelledId = 'cancelledanalyze02'
        const db = new DatabaseSync(join(dataDir, 'app.db'))
        db.prepare(
            `INSERT INTO tasks (id, type, album_id, status, progress, total, payload_json, created_at)
             VALUES (?, 'analyze', ?, 'cancelled', 1, 3, ?, ?)`,
        ).run(cancelledId, albumId, JSON.stringify({ sourceTaskId: importTaskId }), Date.now())
        db.close()
        const retried = (await call('retryTask', { params: { taskId: cancelledId } })) as {
            id: string
        }
        const finished = await waitForValue(async () => {
            const page = (await call('listTasks', {
                query: { albumId, limit: '50' },
            })) as {
                items: TaskRow[]
            }
            const task = page.items.find((item) => item.id === retried.id)
            return task && task.status !== 'running' && task.status !== 'pending' ? task : null
        })
        expect(finished?.status).toBe('completed')
        expect(finished?.result?.analyzed).toBe(3)
    })

    it('没有待分析资产时不创建空任务', async () => {
        const { albumId } = await importAlbum()
        const again = (await call('startAlbumAnalyze', { params: { albumId } })) as {
            taskId: string | null
            pending: number
        }
        expect(again).toMatchObject({ taskId: null, pending: 0 })
    })
})
