/**
 * 资产详情路由：色彩空间探测与读取失败时的兼容降级。
 *
 * 用真实 createEngine + sharp 生成的小图走一遍导入，断言口径与生产一致。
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

/**
 * 调用引擎路由，失败时抛错。
 *
 * @param path 路由路径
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
 * 建临时引擎、建相册并导入一张 JPEG。
 *
 * @returns 相册 ID
 */
async function setup(): Promise<string> {
    root = mkdtempSync(join(tmpdir(), 'picturex-asset-info-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const albumRoot = join(root, 'album')
    mkdirSync(albumRoot, { recursive: true })
    const album = (await call('/albums', 'POST', {
        name: '色彩测试',
        rootPath: albumRoot,
    })) as { id: string }
    const sourceRoot = join(root, 'source')
    mkdirSync(sourceRoot, { recursive: true })
    await sharp({
        create: {
            width: 320,
            height: 240,
            channels: 3,
            background: { r: 40, g: 120, b: 200 },
        },
    })
        .jpeg()
        .toFile(join(sourceRoot, 'sample.jpg'))
    await call('/imports', 'POST', { albumId: album.id, sourceRoot })
    // 导入与并行分析都进入终态后再断言，避免收尾时仍在读临时文件。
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

describe('资产详情色彩空间', () => {
    it('普通 JPEG 返回可读的色彩空间标签', async () => {
        const albumId = await setup()
        const info = (await call('/albums/' + albumId + '/assets/1/info')) as {
            colorSpace: string | null
            filename: string
        }
        // sharp 生成的 JPEG 不带 ICC 配置，按像素空间显示为 sRGB。
        expect(info.filename).toBe('sample.jpg')
        expect(info.colorSpace).toBe('sRGB')
    })

    it('原文件缺失时 colorSpace 为 null，其余字段照常返回', async () => {
        const albumId = await setup()
        const media = (await call('/albums/' + albumId + '/assets/1/media')) as { path: string }
        rmSync(media.path)
        const info = (await call('/albums/' + albumId + '/assets/1/info')) as {
            colorSpace: string | null
            filename: string
            width: number
            height: number
        }
        expect(info.colorSpace).toBeNull()
        expect(info.filename).toBe('sample.jpg')
        expect(info.width).toBe(320)
        expect(info.height).toBe(240)
    })
})
