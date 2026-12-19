/**
 * 资产改名与批量操作必须同步到相册库。
 *
 * 用真实 createEngine 建相册、导入一张 PNG，再直接读 `<相册根>/.px/index.db`，
 * 断言相册库里的文件名/收藏状态与 `app.db` 一致。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { waitForValue } from '../../../helpers/async.ts'
import { createEngine, type Engine } from '../../../../src/main/engine/index.ts'

/** 1×1 PNG。 */
const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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
 * 调用引擎路由。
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
 * 轮询等待导入任务结束。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
async function waitImport(albumId: string): Promise<void> {
    await waitForValue(
        async () => {
            const page = (await call(`/tasks?albumId=${albumId}&limit=50`)) as {
                items: { type: string; status: string }[]
            }
            const importing = page.items.find((item) => item.type === 'import')
            return importing && ['completed', 'failed', 'cancelled'].includes(importing.status)
                ? true
                : null
        },
        { timeoutMs: 20_000, message: '等待导入超时' },
    )
}

/**
 * 建引擎、相册并导入一张图。
 *
 * @returns 相册 ID、相册根与序列号
 */
async function setup(): Promise<{ albumId: string; albumRoot: string; seq: number }> {
    root = mkdtempSync(join(tmpdir(), 'picturex-rename-sync-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const albumRoot = join(root, 'album')
    mkdirSync(albumRoot, { recursive: true })
    const album = (await call('/albums', 'POST', { name: '改名', rootPath: albumRoot })) as {
        id: string
    }
    const sourceRoot = join(root, 'source')
    mkdirSync(sourceRoot, { recursive: true })
    writeFileSync(join(sourceRoot, 'sample.png'), Buffer.from(pngBase64, 'base64'))
    await call('/imports', 'POST', { albumId: album.id, sourceRoot })
    await waitImport(album.id)

    const page = (await call(`/albums/${album.id}/assets?limit=10`)) as {
        items: { seq: number }[]
    }
    expect(page.items).toHaveLength(1)
    return { albumId: album.id, albumRoot, seq: page.items[0]!.seq }
}

/**
 * 读取相册库中的资产行。
 *
 * @param albumRoot 相册根
 * @param seq 序列号
 * @returns 相册库行
 */
function readAlbumRow(albumRoot: string, seq: number): { filename: string; favorite: number } {
    const db = new DatabaseSync(join(albumRoot, '.px', 'index.db'))
    try {
        const row = db.prepare('SELECT filename, favorite FROM assets WHERE seq = ?').get(seq) as
            { filename: string; favorite: number } | undefined
        if (!row) {
            throw new Error('相册库缺少资产行')
        }
        return row
    } finally {
        db.close()
    }
}

describe('资产写入与相册库同步', () => {
    it('单条改名同步到相册库', async () => {
        const { albumId, albumRoot, seq } = await setup()

        await call(`/albums/${albumId}/assets/${String(seq)}`, 'PATCH', { filename: '改名后.png' })

        expect(readAlbumRow(albumRoot, seq).filename).toBe('改名后.png')
    })

    it('批量收藏同步到相册库', async () => {
        const { albumId, albumRoot, seq } = await setup()

        await call(`/albums/${albumId}/assets/batch`, 'POST', {
            action: 'favorite',
            seqs: [seq],
        })

        expect(readAlbumRow(albumRoot, seq).favorite).toBe(1)
    })

    it('批量重命名整批写入相册库', async () => {
        const { albumId, albumRoot, seq } = await setup()

        await call(`/albums/${albumId}/assets/batch`, 'POST', {
            action: 'rename',
            seqs: [seq],
            rename: { prefix: '旅行-', start: 1, pad: 3 },
        })

        expect(readAlbumRow(albumRoot, seq).filename).toBe('旅行-001.png')
    })
})
