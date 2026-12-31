import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { KernelResponse } from '../../../src/renderer/contracts'
import { createEngine, type Engine } from '../../../src/main/bootstrap/index.ts'
import { commandRequest } from '../../helpers/command-request'

/**
 * 创建带示例数据的临时引擎。
 *
 * @returns 引擎与数据目录
 */
async function openEngine(): Promise<{ engine: Engine; dataDir: string }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'picturex-assets-list-'))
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
    return { engine, dataDir }
}

/**
 * 读取成功响应数据。
 *
 * @param response 响应信封
 * @returns 响应数据
 */
async function readData<T>(promise: Promise<KernelResponse<unknown>>): Promise<T> {
    const response = await promise
    if (!response.ok) {
        throw new Error(`请求失败：${response.error.message}`)
    }
    return response.data as T
}

interface AssetItem {
    readonly id: string
    readonly seq: number
    readonly albumId: number
    readonly addedAt: number | null
}

interface AssetPage {
    readonly items: readonly AssetItem[]
    readonly total: number
    readonly nextCursor: string | null
}

describe('相册资产列表分页', () => {
    it('图库跨相册游标分页首尾相接，不重不漏', async () => {
        const { engine, dataDir } = await openEngine()
        try {
            const first = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listLibraryAssets', { id: 'l1', query: { limit: '5' } }),
                ),
            )
            expect(first.total).toBe(18)
            expect(first.items).toHaveLength(5)
            expect(first.nextCursor).not.toBeNull()
            const seen = [...first.items]
            let cursor: string | null = first.nextCursor
            let guard = 0
            while (cursor !== null && guard < 10) {
                const next: AssetPage = await readData(
                    engine.handle(
                        commandRequest('listLibraryAssets', {
                            id: `l2-${String(guard)}`,
                            query: { limit: '5', cursor },
                        }),
                    ),
                )
                seen.push(...next.items)
                cursor = next.nextCursor
                guard += 1
            }
            expect(seen).toHaveLength(18)
            expect(new Set(seen.map((item) => item.id)).size).toBe(18)
            const sorted = [...seen].sort((left, right) =>
                right.addedAt === left.addedAt
                    ? right.albumId - left.albumId || right.seq - left.seq
                    : Number(right.addedAt ?? 0) - Number(left.addedAt ?? 0),
            )
            expect(seen.map((item) => item.id)).toEqual(sorted.map((item) => item.id))
        } finally {
            engine.close()
            rmSync(dataDir, { recursive: true, force: true })
        }
    })

    it('游标翻页不重不漏，排序、offset 与回收站筛选下推 SQL 后语义不变', async () => {
        const { engine, dataDir } = await openEngine()
        try {
            const albums = await readData<{ items: { id: number; assetCount: number }[] }>(
                engine.handle(commandRequest('listAlbums', { id: 'a1', query: { limit: '50' } })),
            )
            const album = albums.items.find((item) => item.assetCount === 6)
            if (album === undefined) {
                throw new Error('示例数据缺少 6 张资产的相册')
            }
            const albumId = String(album.id)

            const seqOrder = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listAssets', {
                        id: 'a2',
                        params: { albumId },
                        query: { limit: '10', sort: 'seq', direction: 'asc' },
                    }),
                ),
            )
            expect(seqOrder.total).toBe(6)
            expect(seqOrder.items.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6])
            expect(seqOrder.nextCursor).toBeNull()

            const first = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listAssets', {
                        id: 'a3',
                        params: { albumId },
                        query: { limit: '2', sort: 'takenAt', direction: 'desc' },
                    }),
                ),
            )
            expect(first.total).toBe(6)
            expect(first.items).toHaveLength(2)
            expect(first.nextCursor).not.toBeNull()
            const seen = [...first.items]
            let cursor: string | null = first.nextCursor
            let guard = 0
            while (cursor !== null && guard < 10) {
                const next: AssetPage = await readData(
                    engine.handle(
                        commandRequest('listAssets', {
                            id: `a4-${String(guard)}`,
                            params: { albumId },
                            query: {
                                limit: '2',
                                sort: 'takenAt',
                                direction: 'desc',
                                cursor,
                            },
                        }),
                    ),
                )
                seen.push(...next.items)
                cursor = next.nextCursor
                guard += 1
            }
            expect(seen).toHaveLength(6)
            expect(new Set(seen.map((item) => item.seq)).size).toBe(6)

            const offsetPage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listAssets', {
                        id: 'a5',
                        params: { albumId },
                        query: { limit: '2', offset: '4', sort: 'seq', direction: 'asc' },
                    }),
                ),
            )
            expect(offsetPage.items.map((item) => item.seq)).toEqual([5, 6])
            expect(offsetPage.nextCursor).toBeNull()

            const trashPage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listAssets', {
                        id: 'a6',
                        params: { albumId },
                        query: { limit: '10', trash: 'true' },
                    }),
                ),
            )
            expect(trashPage.total).toBe(0)
            expect(trashPage.items).toHaveLength(0)

            const favoritePage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listAssets', {
                        id: 'a7',
                        params: { albumId },
                        query: { limit: '10', favorite: 'true' },
                    }),
                ),
            )
            expect(favoritePage.total).toBe(0)
        } finally {
            engine.close()
            rmSync(dataDir, { recursive: true, force: true })
        }
    })

    it('关键词与 Pixiv 文件名筛选走 SQL 后结果与总数一致', async () => {
        const { engine, dataDir } = await openEngine()
        try {
            const albums = await readData<{ items: { id: number; assetCount: number }[] }>(
                engine.handle(commandRequest('listAlbums', { id: 's1', query: { limit: '50' } })),
            )
            const album = albums.items.find((item) => item.assetCount === 6)
            if (album === undefined) {
                throw new Error('示例数据缺少 6 张资产的相册')
            }
            const albumPage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listAssets', {
                        id: 's2',
                        params: { albumId: String(album.id) },
                        query: { limit: '10', search: '00000001' },
                    }),
                ),
            )
            expect(albumPage.total).toBe(1)
            expect(albumPage.items.map((item) => item.seq)).toEqual([1])

            const libraryPage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listLibraryAssets', {
                        id: 's3',
                        query: { limit: '10', search: '00000001' },
                    }),
                ),
            )
            expect(libraryPage.total).toBe(3)
            expect(libraryPage.items).toHaveLength(3)

            const nonePage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listLibraryAssets', {
                        id: 's4',
                        query: { limit: '10', search: '不存在的关键词' },
                    }),
                ),
            )
            expect(nonePage.total).toBe(0)
            expect(nonePage.items).toHaveLength(0)

            const pixivPage = await readData<AssetPage>(
                engine.handle(
                    commandRequest('listLibraryAssets', {
                        id: 's5',
                        query: { limit: '10', pixiv: 'true' },
                    }),
                ),
            )
            expect(pixivPage.total).toBe(0)
        } finally {
            engine.close()
            rmSync(dataDir, { recursive: true, force: true })
        }
    })
})
