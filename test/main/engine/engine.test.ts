import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { openAppDatabase } from '../../../src/main/data/database'
import { createEngine, type Engine } from '../../../src/main/bootstrap/index.ts'
import { createEngineReader } from '../../../src/main/kernel-read.ts'
import { commandRequest } from '../../helpers/command-request'

let engine: Engine | undefined
let dataDir: string | undefined

/**
 * 创建临时引擎。
 * @returns 引擎实例
 */
async function createTempEngine(): Promise<Engine> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-engine-'))
    engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    return engine
}

/**
 * 构造请求信封。
 * @param command 命令名
 * @param input 参数、查询与请求体
 * @returns 信封
 */
function request(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
) {
    return commandRequest(command, { id: 'req-1', ...input })
}

afterEach(async () => {
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        // Windows 上原生模块的文件句柄释放略有滞后，并发跑两个 project 时
        // 偶发 EPERM；短暂重试几次，仍失败就交给系统的临时目录回收。
        for (let attempt = 0; attempt < 5; attempt += 1) {
            try {
                rmSync(dataDir, { recursive: true, force: true })
                break
            } catch {
                await new Promise((resolve) => setTimeout(resolve, 50))
            }
        }
    }
})

describe('engine 骨架', () => {
    it('打开 app.db 并返回 health', async () => {
        const created = await createTempEngine()
        expect(existsSync(created.dbPath)).toBe(true)

        const response = await created.handle(request('health'))

        expect(response.ok).toBe(true)
        if (response.ok) {
            expect(response.data).toMatchObject({ status: 'ok' })
        }
    })

    it('内置模块路由启动即注册', async () => {
        const created = await createTempEngine()
        // 引擎不再经模块宿主装载；内置路由与 Pixiv 模块在 createEngine 时同步注册，
        // 抽查若干 GET 端点应能被路由处理并成功返回，而不是落到未知路由。
        for (const command of [
            'listAlbums',
            'listTasks',
            'listGlobalTags',
            'getSettings',
            'getPixivStatus',
        ]) {
            const response = await created.handle(request(command))
            expect({ command, ok: response.ok }).toEqual({ command, ok: true })
        }
    })

    it('返回示例相册分页', async () => {
        const created = await createTempEngine()

        const response = await created.handle(request('listAlbums'))

        expect(response.ok).toBe(true)
        if (response.ok) {
            const page = response.data as {
                items: { name: string; status: string }[]
                nextCursor: null
            }
            // 示例相册 3 个 + 常驻的全局逻辑相册 1 个。
            expect(page.items.length).toBe(4)
            expect(page.items.every((item) => item.status === 'online')).toBe(true)
            expect(page.items.some((item) => item.name === '全局相册')).toBe(true)
            expect(page.nextCursor).toBeNull()
        }
    })

    it('keyset 翻页且不重复', async () => {
        const created = await createTempEngine()

        const first = await created.handle(request('listAlbums', { query: { limit: '2' } }))
        expect(first.ok).toBe(true)
        if (!first.ok) {
            return
        }
        const firstPage = first.data as {
            items: { id: string; name: string }[]
            nextCursor: string | null
        }
        // 置顶的全局相册额外占一条，其余相册仍按 limit 分页。
        expect(firstPage.items).toHaveLength(3)
        expect(firstPage.items[0]?.name).toBe('全局相册')
        expect(firstPage.nextCursor).not.toBeNull()

        const second = await created.handle(
            request('listAlbums', { query: { limit: '2', cursor: firstPage.nextCursor ?? '' } }),
        )
        expect(second.ok).toBe(true)
        if (!second.ok) {
            return
        }
        const secondPage = second.data as { items: { id: string }[] }
        const firstIds = new Set(firstPage.items.map((item) => item.id))
        expect(secondPage.items.every((item) => !firstIds.has(item.id))).toBe(true)
    })

    it('返回示例资产分页', async () => {
        const created = await createTempEngine()

        const response = await created.handle(
            request('listAssets', { params: { albumId: '0a1b2c3d4e5f' } }),
        )

        expect(response.ok).toBe(true)
        if (response.ok) {
            const page = response.data as {
                items: {
                    albumId: string
                    size: number
                    addedAt: number | null
                    thumbUrls?: Record<string, string>
                }[]
                total?: number
            }
            expect(page.items.length).toBe(6)
            expect(page.items.every((item) => item.size === 1024)).toBe(true)
            expect(page.items.every((item) => typeof item.addedAt === 'number')).toBe(true)
            expect(page.total).toBe(6)
            expect(page.items.every((item) => item.albumId === '0a1b2c3d4e5f')).toBe(true)
            expect(page.items[0]?.thumbUrls?.['64']).toMatch(/\/64\?/)
            expect(page.items[0]?.thumbUrls?.['256']).toMatch(/\/256\?/)
            expect(page.items[0]?.thumbUrls?.['1024']).toMatch(/\/1024\?/)
            // 1600 宽的示例资产不会声明超过原图的档位。
            expect(page.items[0]?.thumbUrls?.['2048']).toBeUndefined()
        }
    })

    it('非法任务游标返回 BAD_REQUEST 而不是 500', async () => {
        const created = await createTempEngine()

        const response = await created.handle(request('listTasks', { query: { cursor: '%%%' } }))

        expect(response.ok).toBe(false)
        if (!response.ok) {
            // 只有游标解析错误才映射为 400，其它异常继续上抛。
            expect(response.error.code).toBe('BAD_REQUEST')
        }
    })

    it('批量重命名前缀拒绝路径分隔符与控制字符', async () => {
        const created = await createTempEngine()

        for (const prefix of ['../x', 'a\\b', 'a\u0000b']) {
            const response = await created.handle(
                request('batchAssets', {
                    params: { albumId: '0a1b2c3d4e5f' },
                    body: { action: 'rename', seqs: [1, 2], rename: { prefix, start: 1, pad: 3 } },
                }),
            )
            expect(response.ok).toBe(false)
            if (!response.ok) {
                expect(response.error.code).toBe('BAD_REQUEST')
            }
        }

        // 正常前缀不受影响。
        const ok = await created.handle(
            request('batchAssets', {
                params: { albumId: '0a1b2c3d4e5f' },
                body: {
                    action: 'rename',
                    seqs: [1, 2],
                    rename: { prefix: '作品_', start: 1, pad: 3 },
                },
            }),
        )
        expect(ok.ok).toBe(true)
    })

    it('相册列表与单册摘要的计数一致', async () => {
        const created = await createTempEngine()
        type Counts = {
            id: string
            assetCount: number
            imageCount: number
            videoCount: number
        }
        // 单册摘要没有独立 GET 路由；用同一份数据库建读取器，直接验证列表与摘要口径一致。
        const summaryDb = openAppDatabase(created.dbPath)
        const reader = createEngineReader({
            database: summaryDb,
            mediaSecret: 'test-secret',
            logger: { info: () => {}, warn: () => {} },
        })
        /**
         * 逐册对比列表行与单册摘要的三个计数。
         *
         * @param items 列表返回的相册行
         * @returns 无
         */
        function expectSameCounts(items: Counts[]): void {
            expect(items.length).toBeGreaterThan(0)
            for (const item of items) {
                const summary = reader.readAlbumSummary(item.id)
                expect({
                    assetCount: summary.assetCount,
                    imageCount: summary.imageCount,
                    videoCount: summary.videoCount,
                }).toEqual({
                    assetCount: item.assetCount,
                    imageCount: item.imageCount,
                    videoCount: item.videoCount,
                })
            }
        }
        try {
            const first = await created.handle(request('listAlbums'))
            const second = await created.handle(request('listAlbums'))
            expect(first.ok && second.ok).toBe(true)
            if (first.ok && second.ok) {
                const a = first.data as { items: Counts[] }
                const b = second.data as { items: Counts[] }
                // 两次翻页结果一致，说明短 TTL 缓存与 SQL 聚合口径相同。
                expect(b.items.map((item) => item.assetCount)).toEqual(
                    a.items.map((item) => item.assetCount),
                )
                expect(a.items.some((item) => item.assetCount > 0)).toBe(true)
                expectSameCounts(a.items)
            }

            // 按资产数排序走 SQL 聚合分支，计数仍需与单册摘要一致。
            const sorted = await created.handle(
                request('listAlbums', { query: { sort: 'assets' } }),
            )
            expect(sorted.ok).toBe(true)
            if (sorted.ok) {
                const page = sorted.data as { items: Counts[] }
                expect(page.items.some((item) => item.assetCount > 0)).toBe(true)
                expectSameCounts(page.items)
            }
        } finally {
            summaryDb.close()
        }
    })

    it('资产总数短 TTL 缓存不改变返回值', async () => {
        const created = await createTempEngine()

        const first = await created.handle(
            request('listAssets', {
                params: { albumId: '0a1b2c3d4e5f' },
                query: { limit: '2' },
            }),
        )
        const second = await created.handle(
            request('listAssets', {
                params: { albumId: '0a1b2c3d4e5f' },
                query: { limit: '4' },
            }),
        )
        expect(first.ok && second.ok).toBe(true)
        if (first.ok && second.ok) {
            // 同一过滤条件复用 COUNT 结果，翻页不改变 total。
            expect((first.data as { total?: number }).total).toBe(6)
            expect((second.data as { total?: number }).total).toBe(6)
        }
    })

    it('资产总数与游标分页无关', async () => {
        const created = await createTempEngine()

        const first = await created.handle(
            request('listAssets', {
                params: { albumId: '0a1b2c3d4e5f' },
                query: { limit: '2' },
            }),
        )
        expect(first.ok).toBe(true)
        if (!first.ok) {
            return
        }
        const firstPage = first.data as {
            items: { seq: number }[]
            nextCursor: string | null
            total?: number
        }
        expect(firstPage.items).toHaveLength(2)
        expect(firstPage.total).toBe(6)
        expect(firstPage.nextCursor).not.toBeNull()

        const second = await created.handle(
            request('listAssets', {
                params: { albumId: '0a1b2c3d4e5f' },
                query: { limit: '2', cursor: firstPage.nextCursor ?? '' },
            }),
        )
        expect(second.ok).toBe(true)
        if (second.ok) {
            const secondPage = second.data as { items: { seq: number }[]; total?: number }
            expect(secondPage.items).toHaveLength(2)
            expect(secondPage.total).toBe(6)
        }

        const library = await created.handle(
            request('listLibraryAssets', { query: { limit: '3' } }),
        )
        expect(library.ok).toBe(true)
        if (library.ok) {
            const page = library.data as { items: unknown[]; total?: number }
            expect(page.items).toHaveLength(3)
            expect(page.total).toBe(18)
        }
    })

    it('外部文件自动归纳进全局图库', async () => {
        const created = await createTempEngine()
        const loose = join(dataDir as string, 'loose.jpg')
        const bytes = await sharp({
            create: { width: 32, height: 24, channels: 3, background: { r: 200, g: 40, b: 80 } },
        })
            .jpeg()
            .toBuffer()
        writeFileSync(loose, bytes)

        const linked = await created.handle(request('linkExternalFile', { body: { path: loose } }))
        expect(linked.ok).toBe(true)
        if (!linked.ok) {
            return
        }
        const link = linked.data as { albumId: string; seq: number; created: boolean }
        expect(link.created).toBe(true)

        // 逻辑相册只有一册：再打开另一个目录的文件仍落在这里。
        const second = join(dataDir as string, 'other', 'second.jpg')
        mkdirSync(join(dataDir as string, 'other'), { recursive: true })
        writeFileSync(second, bytes)
        const again = await created.handle(request('linkExternalFile', { body: { path: second } }))
        expect(again.ok).toBe(true)
        if (again.ok) {
            expect((again.data as { albumId: string }).albumId).toBe(link.albumId)
        }

        const albums = await created.handle(request('listAlbums', { query: { limit: '50' } }))
        expect(albums.ok).toBe(true)
        if (albums.ok) {
            const page = albums.data as { items: { id: string; name: string; kind: string }[] }
            const looseAlbum = page.items.find((item) => item.id === link.albumId)
            expect(looseAlbum?.name).toBe('全局相册')
            expect(looseAlbum?.kind).toBe('linked')
        }

        const library = await created.handle(
            request('listLibraryAssets', { query: { limit: '10', search: 'loose' } }),
        )
        expect(library.ok).toBe(true)
        if (library.ok) {
            const page = library.data as { items: { albumId: string; filename: string }[] }
            expect(page.items.some((item) => item.filename === 'loose.jpg')).toBe(true)
            expect(page.items.every((item) => item.albumId === link.albumId)).toBe(true)
        }
    })

    it('非法分页参数返回 BAD_REQUEST', async () => {
        const created = await createTempEngine()

        const response = await created.handle(request('listAlbums', { query: { limit: '0' } }))

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('BAD_REQUEST')
        }
    })

    it('创建相册并返回真实媒体 URL', async () => {
        const created = await createTempEngine()

        const response = await created.handle(
            request('createAlbum', { body: { name: '旅行相册' } }),
        )
        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        const album = response.data as { id: string; name: string; status: string }
        expect(album.name).toBe('旅行相册')
        expect(album.status).toBe('online')
        expect(existsSync(join(dataDir as string, 'albums', album.id, '.px', 'index.json'))).toBe(
            true,
        )

        const assets = await created.handle(
            request('listAssets', { params: { albumId: '0a1b2c3d4e5f' } }),
        )
        expect(assets.ok).toBe(true)
        if (assets.ok) {
            const page = assets.data as { items: { thumbUrl: string | null }[] }
            expect(page.items[0]?.thumbUrl).toMatch(/^pxasset:\/\//)
        }
    })

    it('默认不写入示例相册', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-engine-'))
        engine = await createEngine({
            dataDir,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        })
        const response = await engine.handle(request('listAlbums'))
        expect(response.ok).toBe(true)
        if (response.ok) {
            // 不写示例相册，但常驻的全局逻辑相册仍在。
            const items = (response.data as { items: { name: string }[] }).items
            expect(items).toHaveLength(1)
            expect(items[0]?.name).toBe('全局相册')
        }
    })

    it('重命名相册', async () => {
        const created = await createTempEngine()

        const response = await created.handle(
            request('updateAlbum', {
                params: { albumId: '0a1b2c3d4e5f' },
                body: { name: '新名字' },
            }),
        )

        expect(response.ok).toBe(true)
        if (response.ok) {
            expect((response.data as { name: string }).name).toBe('新名字')
        }
        const albums = await created.handle(request('listAlbums'))
        if (albums.ok) {
            const page = albums.data as { items: { id: string; name: string }[] }
            expect(page.items.find((item) => item.id === '0a1b2c3d4e5f')?.name).toBe('新名字')
        }
    })

    it('收藏、移入回收站并恢复资产', async () => {
        const created = await createTempEngine()

        const favorite = await created.handle(
            request('favoriteAsset', {
                params: { albumId: '0a1b2c3d4e5f', seq: '1' },
                body: { favorite: true },
            }),
        )
        expect(favorite.ok).toBe(true)
        if (favorite.ok) {
            expect((favorite.data as { favorite: boolean }).favorite).toBe(true)
        }

        const removed = await created.handle(
            request('deleteAsset', { params: { albumId: '0a1b2c3d4e5f', seq: '1' } }),
        )

        expect(removed.ok).toBe(true)

        const active = await created.handle(
            request('listAssets', { params: { albumId: '0a1b2c3d4e5f' } }),
        )
        expect(active.ok).toBe(true)
        if (active.ok) {
            const page = active.data as { items: { seq: number }[] }
            expect(page.items).toHaveLength(5)
            expect(page.items.some((item) => item.seq === 1)).toBe(false)
        }

        const trash = await created.handle(
            request('listAssets', {
                params: { albumId: '0a1b2c3d4e5f' },
                query: { trash: 'true' },
            }),
        )
        expect(trash.ok).toBe(true)
        if (trash.ok) {
            const page = trash.data as { items: { seq: number }[] }
            expect(page.items).toHaveLength(1)
            expect(page.items[0]?.seq).toBe(1)
        }

        const restored = await created.handle(
            request('restoreAsset', { params: { albumId: '0a1b2c3d4e5f', seq: '1' } }),
        )
        expect(restored.ok).toBe(true)

        const after = await created.handle(
            request('listAssets', { params: { albumId: '0a1b2c3d4e5f' } }),
        )
        if (after.ok) {
            expect((after.data as { items: unknown[] }).items).toHaveLength(6)
        }
    })

    it('移除相册并清理资产', async () => {
        const created = await createTempEngine()

        const removed = await created.handle(
            request('deleteAlbum', { params: { albumId: '0a1b2c3d4e5f' } }),
        )
        expect(removed.ok).toBe(true)

        const albums = await created.handle(request('listAlbums'))
        expect(albums.ok).toBe(true)
        if (albums.ok) {
            // 删掉一个示例相册后剩 2 个，加上常驻的全局逻辑相册。
            expect((albums.data as { items: unknown[] }).items).toHaveLength(3)
        }

        const assets = await created.handle(
            request('listAssets', { params: { albumId: '0a1b2c3d4e5f' } }),
        )
        if (assets.ok) {
            expect((assets.data as { items: unknown[] }).items).toHaveLength(0)
        }
    })

    it('全库分页在跨相册同秒同序号时不丢图', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-engine-'))
        const dbPath = join(dataDir, 'app.db')
        const seed = openAppDatabase(dbPath)
        const takenAt = 1_700_000_000_000
        seed.transaction(() => {
            const insertAlbum = seed.prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at)
                 VALUES (?, ?, ?, 2, 0, '{}', 'online', ?, ?)`,
            )
            const insertAsset = seed.prepare(
                `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id,
                    storage_key, filename, ext, mime, kind, size, width, height,
                    taken_at, added_at)
                 VALUES (?, ?, ?, '00000001', ?, ?, ?, 'jpg', 'image/jpeg', 'image',
                    1024, 1600, 1200, ?, ?)`,
            )
            for (const albumId of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']) {
                insertAlbum.run(
                    albumId,
                    join(dataDir as string, albumId),
                    albumId,
                    takenAt,
                    takenAt,
                )
                for (const seq of [1, 2, 3]) {
                    const hex = seq.toString(16).padStart(8, '0')
                    insertAsset.run(
                        albumId,
                        seq,
                        hex,
                        `00000001-${albumId}-${hex}`,
                        `${hex}.jpg`,
                        `${hex}.jpg`,
                        // 两个相册的排序值与序号完全一致：只靠 seq 做 tiebreak 会互相吞掉。
                        takenAt,
                        takenAt,
                    )
                }
            }
        })
        seed.close()
        engine = await createEngine({
            dataDir,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        })

        const collected: string[] = []
        let cursor: string | null = null
        for (let page = 0; page < 10; page += 1) {
            const query: Record<string, string> =
                cursor === null ? { limit: '1' } : { limit: '1', cursor }
            const response = await engine.handle(request('listLibraryAssets', { query }))
            expect(response.ok).toBe(true)
            if (!response.ok) {
                return
            }
            const data = response.data as {
                items: { id: string }[]
                nextCursor: string | null
                total: number
            }
            expect(data.total).toBe(6)
            collected.push(...data.items.map((item) => item.id))
            cursor = data.nextCursor
            if (cursor === null) {
                break
            }
        }
        expect(collected).toHaveLength(6)
        expect(new Set(collected).size).toBe(6)
    })
    it('就绪时推送 engine.ready 事件', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-engine-'))
        const events: string[] = []
        engine = await createEngine({
            dataDir,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
            events: (event) => events.push(event.type),
        })

        expect(events).toEqual(['engine.ready'])
    })
})
