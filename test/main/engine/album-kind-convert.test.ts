import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { KernelResponse } from '../../../src/renderer/contracts'
import { createEngine, type Engine } from '../../../src/main/bootstrap/index.ts'
import { commandRequest } from '../../helpers/command-request'

const engines: { engine: Engine; dataDir: string }[] = []

afterEach(() => {
    for (const item of engines.splice(0)) {
        item.engine.close()
        rmSync(item.dataDir, { recursive: true, force: true })
    }
})

/**
 * 创建带示例数据且启用示例相册的临时引擎。
 *
 * @returns 引擎与数据目录
 */
async function openEngine(): Promise<{ engine: Engine; dataDir: string }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'picturex-album-convert-'))
    const engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: {
            debug: () => undefined,
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
        },
    })
    const opened = { engine, dataDir }
    engines.push(opened)
    return opened
}

/**
 * 读取成功响应数据。
 *
 * @param promise 响应信封
 * @returns 响应数据
 */
async function readData<T>(promise: Promise<KernelResponse<unknown>>): Promise<T> {
    const response = await promise
    if (!response.ok) {
        throw new Error(`请求失败：${response.error.message}`)
    }
    return response.data as T
}

interface AlbumSummaryLike {
    readonly id: number
    readonly assetCount: number
    readonly kind: 'owned' | 'linked'
    readonly rootPath: string | null
}

interface AssetPage {
    readonly items: readonly unknown[]
    readonly total: number
}

describe('相册形态转换路由', () => {
    it('示例相册可在内置与关联形态间往返转换且资产数量不变', async () => {
        const { engine } = await openEngine()
        const albums = await readData<{ items: readonly AlbumSummaryLike[] }>(
            engine.handle(commandRequest('listAlbums', { query: { limit: '50' } })),
        )
        const album = albums.items.find((item) => item.assetCount === 6)
        if (!album || !album.rootPath) {
            throw new Error('示例数据缺少带目录的相册')
        }
        expect(album.kind).toBe('owned')
        expect(existsSync(join(album.rootPath, '.px', 'index.json'))).toBe(true)

        const linked = await readData<AlbumSummaryLike>(
            engine.handle(
                commandRequest('setAlbumKind', {
                    params: { albumId: String(album.id) },
                    body: { kind: 'linked' },
                }),
            ),
        )
        expect(linked.kind).toBe('linked')
        expect(linked.assetCount).toBe(6)
        expect(linked.rootPath).toBe(album.rootPath)
        expect(existsSync(join(album.rootPath, '.px'))).toBe(false)
        const linkedAssets = await readData<AssetPage>(
            engine.handle(
                commandRequest('listAssets', {
                    params: { albumId: String(album.id) },
                    query: { limit: '20' },
                }),
            ),
        )
        expect(linkedAssets.total).toBe(6)

        const owned = await readData<AlbumSummaryLike>(
            engine.handle(
                commandRequest('setAlbumKind', {
                    params: { albumId: String(album.id) },
                    body: { kind: 'owned' },
                }),
            ),
        )
        expect(owned.kind).toBe('owned')
        expect(owned.assetCount).toBe(6)
        expect(existsSync(join(album.rootPath, '.px', 'index.json'))).toBe(true)
        const ownedAssets = await readData<AssetPage>(
            engine.handle(
                commandRequest('listAssets', {
                    params: { albumId: String(album.id) },
                    query: { limit: '20' },
                }),
            ),
        )
        expect(ownedAssets.total).toBe(6)
    })
})
