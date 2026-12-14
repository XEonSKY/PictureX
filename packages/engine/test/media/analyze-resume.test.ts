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
import { createEngine, type Engine } from '../../src/index.ts'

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
 * @param path 路由路径
 * @param method 请求方法
 * @param body 请求体
 * @returns 响应数据
 */
async function call(
    path: string,
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    body?: unknown,
): Promise<unknown> {
    const response = await engine!.handle({ id: 'r', method, path, params: {}, query: {}, body })
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data
}

/** 等待条件成立，超时抛错。 */
async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 30000): Promise<T> {
    const start = Date.now()
    for (;;) {
        const value = await fn()
        if (value) {
            return value
        }
        if (Date.now() - start > timeoutMs) {
            throw new Error('等待超时')
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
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
    const album = (await call('/albums', 'POST', { name: '续跑', rootPath: albumRoot })) as {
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
    await call('/imports', 'POST', { albumId: album.id, sourceRoot: source })
    const tasks = async () =>
        (await call('/tasks?albumId=' + album.id + '&limit=50')) as { items: TaskRow[] }
    const done = await waitFor(async () => {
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
        await call('/albums/' + albumId + '/thumbnails', 'DELETE')
        await call('/tasks/' + importTaskId, 'DELETE')
        const created = (await call('/albums/' + albumId + '/analyze', 'POST')) as {
            taskId: string | null
            pending: number
        }
        expect(created.pending).toBeGreaterThan(0)
        expect(created.taskId).not.toBeNull()
        const finished = await waitFor(async () => {
            const page = (await call('/tasks?albumId=' + albumId + '&limit=50')) as {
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
        await call('/albums/' + albumId + '/thumbnails', 'DELETE')
        await call('/tasks/' + importTaskId, 'DELETE')
        // 直接登记一条“已取消”的分析任务，走与界面相同的重试路由。
        const cancelledId = 'cancelledanalyze02'
        const db = new DatabaseSync(join(dataDir, 'app.db'))
        db.prepare(
            `INSERT INTO tasks (id, type, album_id, status, progress, total, payload_json, created_at)
             VALUES (?, 'analyze', ?, 'cancelled', 1, 3, ?, ?)`,
        ).run(cancelledId, albumId, JSON.stringify({ sourceTaskId: importTaskId }), Date.now())
        db.close()
        const retried = (await call('/tasks/' + cancelledId + '/retry', 'POST')) as { id: string }
        const finished = await waitFor(async () => {
            const page = (await call('/tasks?albumId=' + albumId + '&limit=50')) as {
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
        const again = (await call('/albums/' + albumId + '/analyze', 'POST')) as {
            taskId: string | null
            pending: number
        }
        expect(again).toMatchObject({ taskId: null, pending: 0 })
    })
})
