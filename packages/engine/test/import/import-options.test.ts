/**
 * 导入选项的回归测试：预览统计、重复保留策略与自动标签。
 */
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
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

/** 任务摘要子集。 */
interface TaskRow {
    readonly id: string
    readonly type: string
    readonly status: string
    readonly result: { imported?: number; duplicated?: number } | null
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

/**
 * 建库、建相册并生成源图片。
 *
 * @param count 图片数量
 * @param distinct 生成互不相同的图片
 * @returns 相册 ID 与源目录
 */
async function setup(
    count: number,
    distinct = true,
): Promise<{ albumId: string; sourceRoot: string }> {
    root = mkdtempSync(join(tmpdir(), 'picturex-import-options-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const albumRoot = join(root, 'album')
    mkdirSync(albumRoot, { recursive: true })
    const album = (await call('/albums', 'POST', { name: '选项', rootPath: albumRoot })) as {
        id: string
    }
    const sourceRoot = join(root, 'source')
    mkdirSync(sourceRoot, { recursive: true })
    for (let index = 0; index < count; index += 1) {
        await sharp({
            create: {
                width: 320,
                height: 240,
                channels: 3,
                background: { r: distinct ? 20 + index * 7 : 30, g: 80, b: 140 },
            },
        })
            .jpeg()
            .toFile(join(sourceRoot, 'img-' + String(index) + '.jpg'))
    }
    return { albumId: album.id, sourceRoot }
}

/**
 * 等待最近一个导入任务进入终态。
 *
 * @param albumId 相册 ID
 * @returns 终态任务
 */
async function waitImport(albumId: string): Promise<TaskRow> {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
        const page = (await call('/tasks?albumId=' + albumId + '&limit=100')) as {
            items: TaskRow[]
        }
        const task = page.items.find((item) => item.type === 'import')
        if (task && ['completed', 'failed', 'cancelled'].includes(task.status)) {
            return task
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('导入超时')
}

describe('导入预览与策略', () => {
    it('预览统计文件数、体积与已存在的重复内容', async () => {
        const { albumId, sourceRoot } = await setup(3)

        const empty = (await call('/imports/preview', 'POST', { albumId, sourceRoot })) as {
            total: number
            bytes: number
            duplicates: number | null
            hashed: number
        }
        expect(empty.total).toBe(3)
        expect(empty.bytes).toBeGreaterThan(0)
        expect(empty.duplicates).toBe(0)
        expect(empty.hashed).toBe(3)

        await call('/imports', 'POST', { albumId, sourceRoot })
        await waitImport(albumId)

        const after = (await call('/imports/preview', 'POST', { albumId, sourceRoot })) as {
            total: number
            duplicates: number | null
        }
        expect(after.total).toBe(3)
        expect(after.duplicates).toBe(3)
    })

    it('重复内容默认跳过，rename 时另存为新文件', async () => {
        const { albumId, sourceRoot } = await setup(2)
        await call('/imports', 'POST', { albumId, sourceRoot })
        const first = await waitImport(albumId)
        expect(first.result?.imported).toBe(2)

        await call('/imports', 'POST', { albumId, sourceRoot })
        const skipped = await waitImport(albumId)
        expect(skipped.result?.duplicated).toBe(2)
        expect(skipped.result?.imported).toBe(0)

        await call('/imports', 'POST', {
            albumId,
            sourceRoot,
            options: { onDuplicate: 'rename' },
        })
        const renamed = await waitImport(albumId)
        expect(renamed.result?.imported).toBe(2)

        const page = (await call('/albums/' + albumId + '/assets?limit=20')) as {
            items: { filename: string }[]
            total: number
        }
        // 第二次跳过、第三次改名保留：2 + 0 + 2。
        expect(page.total).toBe(4)
        const names = page.items.map((item) => item.filename).sort()
        expect(names).toContain('img-0 (2).jpg')
        expect(names).toContain('img-1 (2).jpg')
    })

    it('导入成功后追加自动标签', async () => {
        const { albumId, sourceRoot } = await setup(1)
        const tag = (await call('/library/tags', 'POST', {
            name: '导入批次',
            displayName: '导入批次',
        })) as { id: string }

        await call('/imports', 'POST', {
            albumId,
            sourceRoot,
            options: { autoTagIds: [tag.id] },
        })
        await waitImport(albumId)

        const tags = (await call('/albums/' + albumId + '/assets/1/tags')) as {
            items: { name: string }[]
        }
        expect(tags.items.map((item) => item.name)).toEqual(['导入批次'])
    })
})
