/**
 * 导入选项的回归测试：预览统计、重复保留策略与自动标签。
 */
import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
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
 * 调用引擎路由并返回原始响应，用于断言错误码。
 *
 * @param command 命令名
 * @param input 参数、查询与请求体
 * @returns 原始响应
 */
async function callRaw(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
): Promise<Awaited<ReturnType<Engine['handle']>>> {
    return engine!.handle(commandRequest(command, { id: 'r', ...input }))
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
    const album = (await call('createAlbum', { body: { name: '选项', rootPath: albumRoot } })) as {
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
    return waitForValue(
        async () => {
            const page = (await call('listTasks', {
                query: { albumId, limit: '100' },
            })) as {
                items: TaskRow[]
            }
            const task = page.items.find((item) => item.type === 'import')
            return task && ['completed', 'failed', 'cancelled'].includes(task.status) ? task : null
        },
        { timeoutMs: 30_000, message: '导入超时' },
    )
}

describe('导入预览与策略', () => {
    it('预览统计文件数、体积与已存在的重复内容', async () => {
        const { albumId, sourceRoot } = await setup(3)

        const empty = (await call('previewImport', { body: { albumId, sourceRoot } })) as {
            total: number
            bytes: number
            duplicates: number | null
            hashed: number
        }
        expect(empty.total).toBe(3)
        expect(empty.bytes).toBeGreaterThan(0)
        expect(empty.duplicates).toBe(0)
        expect(empty.hashed).toBe(3)

        await call('startImport', { body: { albumId, sourceRoot } })
        await waitImport(albumId)

        const after = (await call('previewImport', { body: { albumId, sourceRoot } })) as {
            total: number
            duplicates: number | null
        }
        expect(after.total).toBe(3)
        expect(after.duplicates).toBe(3)
    })

    it('重复内容默认只留一份，共存时另存为新文件', async () => {
        const { albumId, sourceRoot } = await setup(2)
        await call('startImport', { body: { albumId, sourceRoot } })
        const first = await waitImport(albumId)
        expect(first.result?.imported).toBe(2)

        await call('startImport', { body: { albumId, sourceRoot } })
        const skipped = await waitImport(albumId)
        expect(skipped.result?.duplicated).toBe(2)
        expect(skipped.result?.imported).toBe(0)

        await call('startImport', {
            body: { albumId, sourceRoot, options: { onDuplicate: 'coexist' } },
        })
        const renamed = await waitImport(albumId)
        expect(renamed.result?.imported).toBe(2)

        const page = (await call('listAssets', {
            params: { albumId },
            query: { limit: '20' },
        })) as {
            items: { filename: string }[]
            total: number
        }
        // 第二次跳过、第三次改名保留：2 + 0 + 2。
        expect(page.total).toBe(4)
        const names = page.items.map((item) => item.filename).sort()
        expect(names).toContain('img-0 (2).jpg')
        expect(names).toContain('img-1 (2).jpg')
    })

    it('自动模式同名冲突追加下划线，覆盖模式替换旧文件', async () => {
        const { albumId, sourceRoot } = await setup(1)
        const target = join(sourceRoot, 'img-0.jpg')

        await call('startImport', { body: { albumId, sourceRoot } })
        const first = await waitImport(albumId)
        expect(first.result?.imported).toBe(1)

        // 同名但内容不同：自动模式不覆盖，改为 img-0_1.jpg。
        writeFileSync(
            target,
            await sharp({
                create: {
                    width: 320,
                    height: 240,
                    channels: 3,
                    background: { r: 200, g: 10, b: 10 },
                },
            })
                .jpeg()
                .toBuffer(),
        )
        await call('startImport', { body: { albumId, sourceRoot } })
        const renamed = await waitImport(albumId)
        expect(renamed.result?.imported).toBe(1)

        const afterAuto = (await call('listAssets', {
            params: { albumId },
            query: { limit: '20' },
        })) as {
            items: { filename: string }[]
            total: number
        }
        expect(afterAuto.total).toBe(2)
        expect(afterAuto.items.map((item) => item.filename).sort()).toEqual([
            'img-0.jpg',
            'img-0_1.jpg',
        ])

        // 覆盖模式：旧 img-0.jpg 进回收站，新文件接管同名位置，总数不增加。
        writeFileSync(
            target,
            await sharp({
                create: {
                    width: 320,
                    height: 240,
                    channels: 3,
                    background: { r: 10, g: 10, b: 210 },
                },
            })
                .jpeg()
                .toBuffer(),
        )
        await call('startImport', {
            body: { albumId, sourceRoot, options: { onDuplicate: 'overwrite' } },
        })
        const overwritten = await waitImport(albumId)
        expect(overwritten.result?.imported).toBe(1)

        const afterOverwrite = (await call('listAssets', {
            params: { albumId },
            query: { limit: '20' },
        })) as {
            items: { filename: string }[]
            total: number
        }
        expect(afterOverwrite.total).toBe(2)
        expect(afterOverwrite.items.map((item) => item.filename).sort()).toEqual([
            'img-0.jpg',
            'img-0_1.jpg',
        ])

        const trash = (await call('listAssets', {
            params: { albumId },
            query: { trash: 'true', limit: '20' },
        })) as {
            items: { filename: string }[]
            total: number
        }
        expect(trash.total).toBe(1)
        expect(trash.items[0]?.filename).toBe('img-0.jpg')
    })

    it('单个文件可作为预览与导入源', async () => {
        const { albumId, sourceRoot } = await setup(2)
        const single = join(sourceRoot, 'img-0.jpg')

        const preview = (await call('previewImport', {
            body: { albumId, sourceRoot: single },
        })) as { total: number; duplicates: number | null }
        expect(preview.total).toBe(1)
        expect(preview.duplicates).toBe(0)

        await call('startImport', { body: { albumId, sourceRoot: single } })
        const task = await waitImport(albumId)
        expect(task.result?.imported).toBe(1)
        const page = (await call('listAssets', {
            params: { albumId },
            query: { limit: '20' },
        })) as {
            items: { filename: string }[]
            total: number
        }
        expect(page.total).toBe(1)
        expect(page.items[0]?.filename).toBe('img-0.jpg')
    })

    it('混合目录与文件按源一起扫描', async () => {
        const { albumId, sourceRoot } = await setup(1)
        const extra = join(root as string, 'extra.png')
        await sharp({ create: { width: 48, height: 48, channels: 3, background: '#909090' } })
            .png()
            .toFile(extra)

        const preview = (await call('previewImport', {
            body: { albumId, sourceRoot, sources: [extra] },
        })) as { total: number }
        expect(preview.total).toBe(2)

        await call('startImport', { body: { albumId, sourceRoot, sources: [extra] } })
        const task = await waitImport(albumId)
        expect(task.result?.imported).toBe(2)
        const page = (await call('listAssets', {
            params: { albumId },
            query: { limit: '20' },
        })) as {
            items: { filename: string }[]
        }
        expect(page.items.map((item) => item.filename).sort()).toEqual(
            ['extra.png', 'img-0.jpg'].sort(),
        )
    })

    it('空源、非媒体文件与不存在的路径返回明确错误', async () => {
        const { albumId } = await setup(1)
        const empty = join(root as string, 'empty')
        mkdirSync(empty, { recursive: true })
        const text = join(root as string, 'note.txt')
        writeFileSync(text, 'not media')

        for (const source of [empty, text, join(root as string, 'missing')]) {
            const preview = await callRaw('previewImport', {
                body: { albumId, sourceRoot: source },
            })
            expect(preview.ok).toBe(false)
            if (!preview.ok) {
                expect(preview.error.code).toBe('BAD_REQUEST')
            }
        }
        // 非媒体文件与不存在的路径在路由层立即拒绝。
        for (const source of [text, join(root as string, 'missing')]) {
            const started = await callRaw('startImport', {
                body: { albumId, sourceRoot: source },
            })
            expect(started.ok).toBe(false)
            if (!started.ok) {
                expect(started.error.code).toBe('BAD_REQUEST')
            }
        }
        // 空目录在任务启动后扫描不到媒体，任务以失败收尾。
        const started = await callRaw('startImport', { body: { albumId, sourceRoot: empty } })
        expect(started.ok).toBe(true)
        const failed = await waitImport(albumId)
        expect(failed.status).toBe('failed')
    })

    it('导入成功后追加自动标签', async () => {
        const { albumId, sourceRoot } = await setup(1)
        const tag = (await call('createGlobalTag', {
            body: { name: '导入批次', displayName: '导入批次' },
        })) as { id: string }

        await call('startImport', {
            body: { albumId, sourceRoot, options: { autoTagIds: [tag.id] } },
        })
        await waitImport(albumId)

        const tags = (await call('getAssetTags', {
            params: { albumId, seq: '1' },
        })) as {
            items: { name: string }[]
        }
        expect(tags.items.map((item) => item.name)).toEqual(['导入批次'])
    })
})
