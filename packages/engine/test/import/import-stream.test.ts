/**
 * 导入与分析并行的回归测试。
 *
 * 导入任务一开始就应启动分析任务，边入库边分析：既能观察到导入仍在运行时分析已在跑，
 * 也能在导入完成后拿到完整分析结果；导入被取消时分析任务必须同步取消。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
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

/** 任务摘要子集，测试只关心状态、负载与结果。 */
interface TaskRow {
    readonly id: string
    readonly type: string
    readonly status: string
    readonly payload: Record<string, unknown> | null
    readonly result: { analyzed?: number; failed?: number; remaining?: number } | null
}

/** 终态集合。 */
function isTerminal(status: string): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled'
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
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

/**
 * 建库建相册并生成源图片。
 *
 * @param count 图片数量
 * @returns 相册 ID 与源目录
 */
async function setup(count: number): Promise<{ albumId: string; sourceRoot: string }> {
    root = mkdtempSync(join(tmpdir(), 'picturex-import-stream-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const albumRoot = join(root, 'album')
    mkdirSync(albumRoot, { recursive: true })
    const album = (await call('/albums', 'POST', { name: '并行', rootPath: albumRoot })) as {
        id: string
    }
    const sourceRoot = join(root, 'source')
    mkdirSync(sourceRoot, { recursive: true })
    for (let index = 0; index < count; index += 1) {
        await sharp({
            create: {
                width: 640,
                height: 480,
                channels: 3,
                background: { r: 20 + (index % 200), g: 90, b: 160 },
            },
        })
            .jpeg()
            .toFile(join(sourceRoot, 'img-' + String(index) + '.jpg'))
    }
    return { albumId: album.id, sourceRoot }
}

/** 读取相册下的任务列表。 */
async function listTasks(albumId: string): Promise<TaskRow[]> {
    const page = (await call('/tasks?albumId=' + albumId + '&limit=100')) as { items: TaskRow[] }
    return page.items
}

describe('导入与分析并行', () => {
    it('导入期间分析任务已在运行，结束后按入库张数完成', async () => {
        const { albumId, sourceRoot } = await setup(3)
        await call('/imports', 'POST', { albumId, sourceRoot })
        // 轮询得足够快：导入仍在 running 时就应看到分析任务也已 running。
        let observed = false
        let analyzeTask: TaskRow | undefined
        const deadline = Date.now() + 30000
        while (Date.now() < deadline) {
            const items = await listTasks(albumId)
            const importing = items.find((item) => item.type === 'import')
            analyzeTask = items.find((item) => item.type === 'analyze')
            if (importing?.status === 'running' && analyzeTask?.status === 'running') {
                observed = true
                break
            }
            if (
                importing &&
                analyzeTask &&
                isTerminal(importing.status) &&
                isTerminal(analyzeTask.status)
            ) {
                break
            }
            await new Promise((resolve) => setTimeout(resolve, 0))
        }
        expect(observed).toBe(true)
        expect(analyzeTask?.payload).toMatchObject({ source: 'import-stream' })
        const finished = await waitFor(async () => {
            const items = await listTasks(albumId)
            const task = items.find((item) => item.type === 'analyze')
            return task && task.status === 'completed' ? task : null
        })
        expect(finished.result?.analyzed).toBe(3)
        expect(finished.result?.failed).toBe(0)
        expect(finished.result?.remaining).toBe(0)
    })

    it('取消导入时同步取消分析任务', async () => {
        const { albumId, sourceRoot } = await setup(60)
        const created = (await call('/imports', 'POST', { albumId, sourceRoot })) as {
            taskId: string
        }
        // 分析任务在首次入库时才创建，先确认它已出现再取消，覆盖「已创建则取消」的路径。
        await waitFor(async () => {
            const items = await listTasks(albumId)
            const importing = items.find((item) => item.id === created.taskId)
            const analyze = items.find((item) => item.type === 'analyze')
            return importing?.status === 'running' && analyze ? analyze : null
        })
        await call('/tasks/' + created.taskId + '/cancel', 'POST')
        const cancelled = await waitFor(async () => {
            const items = await listTasks(albumId)
            const analyze = items.find((item) => item.type === 'analyze')
            if (!analyze) {
                return null
            }
            return isTerminal(analyze.status) ? analyze : null
        })
        expect(cancelled.status).toBe('cancelled')
        const imported = await waitFor(async () => {
            const items = await listTasks(albumId)
            const task = items.find((item) => item.type === 'import')
            return task && isTerminal(task.status) ? task : null
        })
        expect(imported.status).toBe('cancelled')
    }, 30_000)

    it('纯重复导入不产生分析任务', async () => {
        const { albumId, sourceRoot } = await setup(1)
        const first = (await call('/imports', 'POST', { albumId, sourceRoot })) as {
            taskId: string
        }
        await waitFor(async () => {
            const items = await listTasks(albumId)
            const importing = items.find((item) => item.id === first.taskId)
            const analyze = items.find((item) => item.type === 'analyze')
            return importing &&
                isTerminal(importing.status) &&
                analyze &&
                isTerminal(analyze.status)
                ? analyze
                : null
        })
        const before = (await listTasks(albumId)).filter((item) => item.type === 'analyze').length
        expect(before).toBe(1)
        // 同一张图再导一次：全部命中去重，不应再创建分析任务，也不留下空任务记录。
        const second = (await call('/imports', 'POST', { albumId, sourceRoot })) as {
            taskId: string
        }
        const finished = await waitFor(async () => {
            const items = await listTasks(albumId)
            const importing = items.find((item) => item.id === second.taskId)
            return importing && isTerminal(importing.status) ? importing : null
        })
        expect(finished.status).toBe('completed')
        const after = (await listTasks(albumId)).filter((item) => item.type === 'analyze').length
        expect(after).toBe(before)
    })
})
