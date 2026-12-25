/**
 * 相册形态转换与关联相册文件变化检测回归。
 *
 * 用真实引擎与临时目录跑通「关联 → 内置 → 关联」，以及文件新增、删除、修改后的重扫。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { createEngine, type Engine } from '../../../src/main/bootstrap/index.ts'
import { commandRequest } from '../../helpers/command-request'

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
 * 建引擎并准备一个含图片的文件夹。
 *
 * @param count 图片数量
 * @returns 数据目录、图片目录与相册 ID
 */
async function setupLinked(count: number): Promise<{
    dataDir: string
    mediaRoot: string
    albumId: string
}> {
    root = mkdtempSync(join(tmpdir(), 'picturex-album-kind-'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const mediaRoot = join(root, 'media')
    mkdirSync(mediaRoot, { recursive: true })
    for (let index = 0; index < count; index += 1) {
        await sharp({
            create: {
                width: 320,
                height: 240,
                channels: 3,
                background: { r: 30 + index * 40, g: 90, b: 160 },
            },
        })
            .jpeg()
            .toFile(join(mediaRoot, 'photo-' + String(index) + '.jpg'))
    }
    const album = (await call('createAlbum', {
        body: { name: '关联测试', rootPath: mediaRoot, mode: 'linked' },
    })) as { id: string; kind: string }
    expect(album.kind).toBe('linked')
    return { dataDir, mediaRoot, albumId: album.id }
}

/**
 * 读取相册摘要。
 *
 * @param albumId 相册 ID
 * @returns 摘要
 */
async function summaryOf(albumId: string): Promise<{ kind: string; assetCount: number }> {
    const page = (await call('listAlbums', { query: { limit: '200' } })) as {
        items: { id: string; kind: string; assetCount: number }[]
    }
    const found = page.items.find((item) => item.id === albumId)
    if (!found) {
        throw new Error('相册不在列表中')
    }
    return found
}

describe('相册形态转换与文件变化检测', () => {
    it('关联相册转内置相册后写入 .px 且资产不丢，再转回关联', async () => {
        const { mediaRoot, albumId } = await setupLinked(3)

        const owned = (await call('setAlbumKind', {
            params: { albumId },
            body: { kind: 'owned' },
        })) as { kind: string; assetCount: number }
        expect(owned.kind).toBe('owned')
        expect(existsSync(join(mediaRoot, '.px', 'index.json'))).toBe(true)
        expect(owned.assetCount).toBe(3)

        const assets = (await call('listAssets', {
            params: { albumId },
            query: { limit: '10' },
        })) as {
            items: { filename: string }[]
        }
        expect(assets.items).toHaveLength(3)
        expect((await summaryOf(albumId)).kind).toBe('owned')

        const linked = (await call('setAlbumKind', {
            params: { albumId },
            body: { kind: 'linked' },
        })) as { kind: string; assetCount: number }
        expect(linked.kind).toBe('linked')
        expect(linked.assetCount).toBe(3)
        expect((await summaryOf(albumId)).kind).toBe('linked')
    })

    it('重扫时登记新增文件、解除消失文件并刷新大小变化的记录', async () => {
        const { mediaRoot, albumId } = await setupLinked(3)
        const firstPath = join(mediaRoot, 'photo-0.jpg')
        const before = statSync(firstPath).size

        // 修改一个文件（大小变化），删掉一个，再新增一个。
        await sharp({
            create: {
                width: 640,
                height: 480,
                channels: 3,
                background: { r: 200, g: 40, b: 60 },
            },
        })
            .png()
            .toFile(join(mediaRoot, 'photo-1.png'))
        rmSync(join(mediaRoot, 'photo-2.jpg'))
        await sharp({
            create: {
                width: 300,
                height: 300,
                channels: 3,
                background: { r: 10, g: 200, b: 90 },
            },
        })
            .jpeg()
            .toFile(join(mediaRoot, 'photo-new.jpg'))
        writeFileSync(firstPath, Buffer.alloc(before + 1024, 7))

        const result = (await call('rescanLinkedAlbum', { params: { albumId }, body: {} })) as {
            added: number
            removed: number
            modified: number
        }
        expect(result.added).toBe(2)
        expect(result.removed).toBe(1)
        expect(result.modified).toBe(1)

        const assets = (await call('listAssets', {
            params: { albumId },
            query: { limit: '20' },
        })) as {
            items: { filename: string; size: number }[]
        }
        const names = assets.items.map((item) => item.filename).sort()
        expect(names).toContain('photo-new.jpg')
        expect(names).not.toContain('photo-2.jpg')
        const first = assets.items.find((item) => item.filename === 'photo-0.jpg')
        expect(first?.size).toBe(before + 1024)
    })
    it('重新关联已有 .px 的文件夹时复用清单里的相册 ID 并导入既有资产', async () => {
        const { mediaRoot, albumId } = await setupLinked(2)
        // 转成内置后文件夹里带有 `.px`，清单记录着原相册 ID。
        await call('setAlbumKind', { params: { albumId }, body: { kind: 'owned' } })
        expect(existsSync(join(mediaRoot, '.px', 'index.json'))).toBe(true)
        // 删除登记但保留文件夹，模拟「把已有相册文件夹重新关联进来」。
        await call('deleteAlbum', { params: { albumId } })

        const relinked = (await call('createAlbum', {
            body: { name: '重新关联', rootPath: mediaRoot, mode: 'linked' },
        })) as { id: string; kind: string; assetCount: number }

        // 必须沿用 album.json 里的 ID：新 ID 会让 index.db 的资产一条都导不进来。
        expect(relinked.id).toBe(albumId)
        expect(relinked.kind).toBe('linked')
        expect(relinked.assetCount).toBe(2)
        const assets = (await call('listAssets', {
            params: { albumId },
            query: { limit: '10' },
        })) as {
            items: { filename: string }[]
        }
        expect(assets.items).toHaveLength(2)
    })

    it('资产列表支持按偏移直接取目标区域，并与总数一致', async () => {
        const { albumId } = await setupLinked(5)

        const first = (await call('listAssets', {
            params: { albumId },
            query: { limit: '2', offset: '0', sort: 'seq', direction: 'asc' },
        })) as { items: { seq: number }[]; total: number; nextCursor: string | null }
        const middle = (await call('listAssets', {
            params: { albumId },
            query: { limit: '2', offset: '2', sort: 'seq', direction: 'asc' },
        })) as { items: { seq: number }[]; total: number; nextCursor: string | null }

        expect(first.total).toBe(5)
        expect(middle.total).toBe(5)
        expect(first.items.map((item) => item.seq)).toEqual([1, 2])
        expect(middle.items.map((item) => item.seq)).toEqual([3, 4])
        // 偏移页也能继续按游标向后翻页。
        const next = (await call('listAssets', {
            params: { albumId },
            query: {
                limit: '2',
                sort: 'seq',
                direction: 'asc',
                cursor: middle.nextCursor ?? '',
            },
        })) as { items: { seq: number }[] }
        expect(next.items.map((item) => item.seq)).toEqual([5])
    })
})
