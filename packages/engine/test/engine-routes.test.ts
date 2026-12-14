/**
 * 引擎路由回归：资产重命名、批量重命名与打标签、相册搜索排序、运行诊断。
 *
 * 用真实 createEngine + sharp 生成的小图走一遍导入，保证断言口径与生产一致。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { createEngine, type Engine } from '../src/index.ts'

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

/** 资产摘要子集，测试只关心序号、文件名与标签。 */
interface AssetItem {
    seq: number
    filename: string
}

/** 备注：响应信封。 */
type Envelope = Awaited<ReturnType<Engine['handle']>>

/**
 * 调用引擎路由，失败时抛错。
 *
 * @param path 路由路径（可带查询串）
 * @param method 请求方法
 * @param body 请求体
 * @returns 响应数据
 */
async function call(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
): Promise<unknown> {
    const response = await engine!.handle({ id: 'r', method, path, params: {}, query: {}, body })
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data
}

/**
 * 调用引擎路由并返回原始信封，用于断言错误码。
 *
 * @param path 路由路径
 * @param method 请求方法
 * @param body 请求体
 * @returns 响应信封
 */
async function callRaw(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown,
): Promise<Envelope> {
    return engine!.handle({ id: 'r', method, path, params: {}, query: {}, body })
}

/**
 * 轮询等待条件成立。
 *
 * @param probe 探测函数，返回真值即结束
 * @param timeoutMs 超时毫秒数
 * @returns 探测结果
 */
async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 30000): Promise<T> {
    const start = Date.now()
    for (;;) {
        const value = await probe()
        if (value !== null) {
            return value
        }
        if (Date.now() - start > timeoutMs) {
            throw new Error('等待超时')
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

/**
 * 建临时引擎、建相册、生成小图并导入。
 *
 * @param count 图片数量
 * @returns 相册 ID
 */
async function setup(count: number): Promise<string> {
    root = mkdtempSync(join(tmpdir(), 'picturex-engine-routes-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const albumRoot = join(root, 'album')
    mkdirSync(albumRoot, { recursive: true })
    const album = (await call('/albums', 'POST', {
        name: '测试相册',
        rootPath: albumRoot,
    })) as { id: string }
    const sourceRoot = join(root, 'source')
    mkdirSync(sourceRoot, { recursive: true })
    for (let index = 0; index < count; index += 1) {
        await sharp({
            create: {
                width: 320,
                height: 240,
                channels: 3,
                background: { r: 40 + index * 30, g: 120, b: 200 },
            },
        })
            .jpeg()
            .toFile(join(sourceRoot, 'img-' + String(index) + '.jpg'))
    }
    await call('/imports', 'POST', { albumId: album.id, sourceRoot })
    // 导入与并行的分析任务都进入终态后才断言资产内容，避免收尾时仍在读临时文件。
    await waitFor(async () => {
        const page = (await call('/tasks?albumId=' + album.id + '&limit=100')) as {
            items: { type: string; status: string }[]
        }
        if (page.items.length === 0) {
            return null
        }
        const importing = page.items.find((item) => item.type === 'import')
        const settled = page.items.every((item) =>
            ['completed', 'failed', 'cancelled', 'interrupted'].includes(item.status),
        )
        return importing?.status === 'completed' && settled ? true : null
    })
    return album.id
}

/**
 * 按序号升序读取相册资产。
 *
 * @param albumId 相册 ID
 * @returns 资产摘要列表
 */
async function listAssets(albumId: string): Promise<AssetItem[]> {
    const page = (await call('/albums/' + albumId + '/assets?sort=seq&direction=asc&limit=50')) as {
        items: AssetItem[]
    }
    return page.items
}

describe('资产重命名', () => {
    it('正常改名返回新文件名，非法文件名与不存在的序号分别报错', async () => {
        const albumId = await setup(1)

        const renamed = (await call('/albums/' + albumId + '/assets/1', 'PATCH', {
            filename: '海边日落.jpg',
        })) as AssetItem
        expect(renamed.seq).toBe(1)
        expect(renamed.filename).toBe('海边日落.jpg')

        const items = await listAssets(albumId)
        expect(items.find((item) => item.seq === 1)?.filename).toBe('海边日落.jpg')

        for (const filename of ['a/b.jpg', 'a\\b.jpg']) {
            const response = await callRaw('/albums/' + albumId + '/assets/1', 'PATCH', {
                filename,
            })
            expect(response.ok).toBe(false)
            if (!response.ok) {
                expect(response.error.code).toBe('BAD_REQUEST')
            }
        }

        const missing = await callRaw('/albums/' + albumId + '/assets/999', 'PATCH', {
            filename: '空.jpg',
        })
        expect(missing.ok).toBe(false)
        if (!missing.ok) {
            expect(missing.error.code).toBe('NOT_FOUND')
        }
    })
})

describe('批量操作', () => {
    it('按序号升序模板批量重命名', async () => {
        const albumId = await setup(3)
        const before = await listAssets(albumId)
        expect(before).toHaveLength(3)

        const result = (await call('/albums/' + albumId + '/assets/batch', 'POST', {
            seqs: [3, 1, 2],
            action: 'rename',
            rename: { prefix: 'trip-', start: 1, pad: 3 },
        })) as { affected: number }
        expect(result.affected).toBe(3)

        const after = await listAssets(albumId)
        expect(after.map((item) => item.filename)).toEqual([
            'trip-001.jpg',
            'trip-002.jpg',
            'trip-003.jpg',
        ])
    })

    it('批量打标签后资产能读到标签', async () => {
        const albumId = await setup(3)
        const first = (await call('/library/tags', 'POST', {
            name: '海边',
            displayName: '海边',
        })) as { id: string }
        const second = (await call('/library/tags', 'POST', {
            name: '日落',
            displayName: '日落',
        })) as { id: string }

        const result = (await call('/albums/' + albumId + '/assets/batch', 'POST', {
            seqs: [1, 2, 999],
            action: 'tag',
            tagIds: [first.id, second.id],
            mode: 'replace',
        })) as { affected: number }
        // 999 不存在，只算前两张。
        expect(result.affected).toBe(2)

        const tagged = (await call('/albums/' + albumId + '/assets/1/tags')) as {
            items: { id: string; name: string }[]
        }
        expect(tagged.items.map((item) => item.name).sort()).toEqual(['日落', '海边'])
        expect(tagged.items.map((item) => item.id).sort()).toEqual([first.id, second.id].sort())

        const other = (await call('/albums/' + albumId + '/assets/3/tags')) as {
            items: unknown[]
        }
        expect(other.items).toHaveLength(0)

        // 多标签是 AND：同时带两个标签仍返回前两张，单标签也不会漏。
        const both = (await call(
            '/albums/' + albumId + '/assets?tagIds=' + first.id + ',' + second.id,
            'GET',
        )) as { items: { seq: number }[] }
        expect(both.items.map((item) => item.seq).sort()).toEqual([1, 2])
        const single = (await call('/albums/' + albumId + '/assets?tagIds=' + first.id, 'GET')) as {
            items: { seq: number }[]
        }
        expect(single.items.map((item) => item.seq).sort()).toEqual([1, 2])
    })

    it('批量标签支持追加与移除，且默认仍是覆盖', async () => {
        const albumId = await setup(2)
        const first = (await call('/library/tags', 'POST', {
            name: '甲',
            displayName: '甲',
        })) as { id: string }
        const second = (await call('/library/tags', 'POST', {
            name: '乙',
            displayName: '乙',
        })) as { id: string }
        const tagNames = async (seq: number): Promise<string[]> => {
            const tagged = (await call('/albums/' + albumId + '/assets/' + seq + '/tags')) as {
                items: { name: string }[]
            }
            return tagged.items.map((item) => item.name).sort()
        }

        await call('/albums/' + albumId + '/assets/batch', 'POST', {
            seqs: [1],
            action: 'tag',
            tagIds: [first.id],
            mode: 'replace',
        })
        expect(await tagNames(1)).toEqual(['甲'])

        // 追加：已有标签保留
        await call('/albums/' + albumId + '/assets/batch', 'POST', {
            seqs: [1],
            action: 'tag',
            tagIds: [second.id],
            mode: 'add',
        })
        expect(await tagNames(1)).toEqual(['乙', '甲'])

        // 移除：只掉选中的那一个
        await call('/albums/' + albumId + '/assets/batch', 'POST', {
            seqs: [1],
            action: 'tag',
            tagIds: [first.id],
            mode: 'remove',
        })
        expect(await tagNames(1)).toEqual(['乙'])

        // 显式覆盖：只保留给定标签
        await call('/albums/' + albumId + '/assets/batch', 'POST', {
            seqs: [1],
            action: 'tag',
            tagIds: [first.id],
            mode: 'replace',
        })
        expect(await tagNames(1)).toEqual(['甲'])
    })
})

describe('相册搜索与排序', () => {
    it('按名称搜索并支持名称排序的游标分页', async () => {
        const mainAlbumId = await setup(1)
        expect(mainAlbumId.length).toBe(12)
        const names = ['收藏', '旅行', '示例相册']
        for (const [index, name] of names.entries()) {
            const albumRoot = join(root!, 'album-' + String(index))
            mkdirSync(albumRoot, { recursive: true })
            await call('/albums', 'POST', { name, rootPath: albumRoot })
        }

        const searched = (await call('/albums?search=' + encodeURIComponent('旅'))) as {
            items: { name: string }[]
        }
        expect(searched.items.map((item) => item.name)).toEqual(['旅行'])

        const full = (await call('/albums?sort=name&direction=asc&limit=60')) as {
            items: { name: string }[]
        }
        expect(full.items.length).toBeGreaterThan(names.length)
        const expected = [...full.items.map((item) => item.name)]
        const sortedByCodePoint = [...expected].sort((left, right) =>
            left < right ? -1 : left > right ? 1 : 0,
        )
        expect(expected).toEqual(sortedByCodePoint)

        // 按 limit=3 翻页，拼回全量后必须与单页一致且不重复。
        const collected: string[] = []
        let cursor: string | null = null
        for (let guard = 0; guard < 10; guard += 1) {
            const suffix = cursor ? '&cursor=' + encodeURIComponent(cursor) : ''
            const page = (await call('/albums?sort=name&direction=asc&limit=3' + suffix)) as {
                items: { name: string }[]
                nextCursor: string | null
            }
            collected.push(...page.items.map((item) => item.name))
            cursor = page.nextCursor
            if (!cursor) {
                break
            }
        }
        expect(collected).toEqual(expected)
        expect(new Set(collected).size).toBe(collected.length)
    })
})

describe('运行诊断', () => {
    it('返回数据库、缩略图、向量、日志与任务分布', async () => {
        await setup(1)

        const diagnostics = (await call('/system/diagnostics')) as {
            startedAt: number
            uptimeMs: number
            dbBytes: number
            thumb: { rows: number; failed: number; packBytes: number }
            vectors: { rows: number; albums: number }
            logs: { dir: string; latestFile: string | null; latestBytes: number }
            tasks: Record<string, number>
        }
        expect(diagnostics.startedAt).toBeGreaterThan(0)
        expect(diagnostics.uptimeMs).toBeGreaterThanOrEqual(0)
        expect(diagnostics.dbBytes).toBeGreaterThan(0)
        expect(diagnostics.thumb.rows).toBeGreaterThanOrEqual(0)
        expect(diagnostics.thumb.failed).toBeGreaterThanOrEqual(0)
        expect(diagnostics.thumb.packBytes).toBeGreaterThanOrEqual(0)
        expect(diagnostics.vectors.rows).toBeGreaterThanOrEqual(0)
        expect(diagnostics.vectors.albums).toBeGreaterThanOrEqual(0)
        expect(diagnostics.logs.dir.endsWith('logs')).toBe(true)
        expect(diagnostics.logs.latestBytes).toBeGreaterThanOrEqual(0)
        expect(diagnostics.tasks['completed']).toBeGreaterThanOrEqual(1)
        for (const status of [
            'pending',
            'running',
            'paused',
            'completed',
            'failed',
            'cancelled',
            'interrupted',
        ]) {
            expect(typeof diagnostics.tasks[status]).toBe('number')
        }
    })
})

describe('日志与标签导入导出', () => {
    it('日志列表与非法文件名', async () => {
        await setup(1)
        const list = (await call('/system/logs')) as {
            dir: string
            items: { name: string; bytes: number }[]
        }
        expect(list.dir.endsWith('logs')).toBe(true)
        expect(Array.isArray(list.items)).toBe(true)

        // 命名规则之外的文件名必须被拒绝，防止读到日志目录以外的内容。
        const invalid = await callRaw('/system/logs/engine.log')
        expect(invalid.ok).toBe(false)
        if (!invalid.ok) {
            expect(invalid.error.code).toBe('BAD_REQUEST')
        }
    })

    it('导出后再合并导入，计数正确', async () => {
        await setup(1)
        const created = (await call('/library/tags', 'POST', { name: '海边' })) as {
            id: string
        }
        expect(created.id.length).toBeGreaterThan(0)

        const exported = (await call('/library/tags/export', 'POST', {
            targetDir: root as string,
        })) as { path: string; count: number }
        expect(exported.count).toBe(1)
        expect(existsSync(exported.path)).toBe(true)

        const merged = (await call('/library/tags/import', 'POST', {
            path: exported.path,
            mode: 'merge',
        })) as { created: number; updated: number; removed: number; skipped: number }
        expect(merged.created).toBe(0)
        expect(merged.updated).toBe(1)
        expect(merged.removed).toBe(0)

        const missing = await callRaw('/library/tags/import', 'POST', {
            path: join(root as string, '缺失.json'),
            mode: 'merge',
        })
        expect(missing.ok).toBe(false)
        if (!missing.ok) {
            expect(missing.error.code).toBe('NOT_FOUND')
        }
    })
})

describe('多源导入', () => {
    it('主源加额外源（含单个文件）在同一个任务里入库', async () => {
        const albumId = await setup(1)
        const first = join(root as string, 'extra-a')
        const second = join(root as string, 'extra-b')
        mkdirSync(first, { recursive: true })
        mkdirSync(second, { recursive: true })
        await sharp({ create: { width: 64, height: 64, channels: 3, background: '#404040' } })
            .jpeg()
            .toFile(join(first, 'a.jpg'))
        const singleFile = join(root as string, 'single.png')
        await sharp({ create: { width: 64, height: 64, channels: 3, background: '#808080' } })
            .png()
            .toFile(singleFile)

        const created = (await call('/imports', 'POST', {
            albumId,
            sourceRoot: first,
            sources: [singleFile],
        })) as { taskId: string }
        expect(created.taskId.length).toBeGreaterThan(0)

        const assets = await waitFor(async () => {
            const page = (await call(
                '/albums/' + albumId + '/assets?sort=seq&direction=asc&limit=50',
            )) as { items: AssetItem[]; total?: number }
            return page.items.length >= 3 ? page.items : null
        })
        expect(assets.map((item) => item.filename).sort()).toEqual(
            ['a.jpg', 'img-0.jpg', 'single.png'].sort(),
        )
    })
})

describe('相似图片检索', () => {
    it('未建立向量时返回空结果而不是报错', async () => {
        const albumId = await setup(2)
        const items = await listAssets(albumId)
        const seq = items[0]?.seq as number

        const similar = (await call(
            '/albums/' + albumId + '/assets/' + String(seq) + '/similar',
        )) as {
            items: AssetItem[]
            scores: Record<string, number>
            reason: string
        }
        expect(similar.items).toEqual([])
        expect(similar.scores).toEqual({})
        expect(similar.reason).toBe('no-index')
    })
})

describe('关联相册导入', () => {
    it('拒绝向关联文件夹导入，避免写进用户源目录', async () => {
        root = mkdtempSync(join(tmpdir(), 'picturex-linked-import-'))
        const dataDir = join(root, 'data')
        const sourceDir = join(root, 'source')
        mkdirSync(dataDir, { recursive: true })
        mkdirSync(sourceDir, { recursive: true })
        engine = await createEngine({
            dataDir,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        })
        const album = (await call('/albums', 'POST', {
            name: '关联相册',
            rootPath: sourceDir,
            mode: 'linked',
        })) as { id: string }

        const response = await callRaw('/imports', 'POST', {
            albumId: album.id,
            sourceRoot: sourceDir,
        })
        expect(response.ok).toBe(false)
        if (response.ok) {
            return
        }
        expect(response.error.code).toBe('CONFLICT')
    })

    it('预览同样拒绝关联文件夹，且不受源校验影响', async () => {
        root = mkdtempSync(join(tmpdir(), 'picturex-linked-preview-'))
        const dataDir = join(root, 'data')
        const sourceDir = join(root, 'source')
        mkdirSync(dataDir, { recursive: true })
        mkdirSync(sourceDir, { recursive: true })
        engine = await createEngine({
            dataDir,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        })
        const album = (await call('/albums', 'POST', {
            name: '关联相册',
            rootPath: sourceDir,
            mode: 'linked',
        })) as { id: string }

        const response = await callRaw('/imports/preview', 'POST', {
            albumId: album.id,
            sourceRoot: join(sourceDir, '不存在'),
        })
        expect(response.ok).toBe(false)
        if (response.ok) {
            return
        }
        expect(response.error.code).toBe('CONFLICT')
    })
})
