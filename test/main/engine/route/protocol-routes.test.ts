import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { KernelRequest } from '../../../../src/renderer/contracts'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database'
import { createEngine, type Engine } from '../../../../src/main/kernel'
import { putThumb, thumbPackPath } from '../../../../src/main/data/media/thumbs/cache.ts'
import { readThumbForProtocol } from '../../../../src/main/data/media/thumbs/read.ts'
import { commandRequest } from '../../../helpers/command-request'

/** 示例相册 ID，与引擎示例数据一致。 */
const albumId = '0a1b2c3d4e5f'

let engine: Engine | undefined
let database: AppDatabase | undefined
let dataDir: string | undefined
let albumRoot: string | undefined

/**
 * 创建带示例数据的临时引擎与数据库连接。
 *
 * @returns 临时数据目录
 */
async function setup(): Promise<string> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-media-route-'))
    engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    database = openAppDatabase(join(dataDir, 'app.db'))
    return dataDir
}

afterEach(() => {
    database?.close()
    database = undefined
    engine?.close()
    engine = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 构造媒体路由请求信封。
 *
 * @param path 请求路径
 * @returns 信封
 */
function request(
    command: string,
    params: Record<string, string>,
    query: Record<string, string> = {},
): KernelRequest {
    return commandRequest(command, { id: 'req-1', params, query })
}

/**
 * 准备带真实媒体目录的相册，并写入一张缩略图。
 *
 * @returns 缩略图字节
 */
async function prepareAlbumMedia(): Promise<Buffer> {
    const dir = await setup()
    albumRoot = join(dir, 'album')
    mkdirSync(join(albumRoot, '0000'), { recursive: true })
    writeFileSync(join(albumRoot, '0000', '00000001.jpg'), Buffer.from('original'))
    database?.prepare('UPDATE albums SET root_path = ? WHERE id = ?').run(albumRoot, albumId)
    const thumb = Buffer.from('fake-jpeg-bytes')
    await putThumb({
        database: database as AppDatabase,
        cacheRoot: join(dir, 'cache'),
        albumId,
        assetSeq: 1,
        size: 256,
        data: thumb,
        fingerprint: 'f',
    })
    return thumb
}

describe('缩略图协议读取', () => {
    it('命中请求档位时不标记回退', async () => {
        const dir = await setup()
        const thumb = Buffer.from('fake-jpeg-bytes')
        await putThumb({
            database: database as AppDatabase,
            cacheRoot: join(dir, 'cache'),
            albumId,
            assetSeq: 1,
            size: 256,
            data: thumb,
            fingerprint: 'f',
        })

        const result = await readThumbForProtocol(
            database as AppDatabase,
            join(dir, 'cache'),
            albumId,
            1,
            256,
        )

        expect(result?.fallback).toBe(false)
        expect(result?.data.equals(thumb)).toBe(true)
        expect(result?.revision).not.toBe('missing')
    })

    it('请求档位缺失时就近回退并标记回退', async () => {
        const dir = await setup()
        const thumb = Buffer.from('fake-jpeg-bytes')
        await putThumb({
            database: database as AppDatabase,
            cacheRoot: join(dir, 'cache'),
            albumId,
            assetSeq: 1,
            size: 1024,
            data: thumb,
            fingerprint: 'f',
        })

        const result = await readThumbForProtocol(
            database as AppDatabase,
            join(dir, 'cache'),
            albumId,
            1,
            256,
        )

        expect(result?.fallback).toBe(true)
        expect(result?.data.equals(thumb)).toBe(true)
    })

    it('全部档位缺失时返回 null 且不抛错', async () => {
        const dir = await setup()

        expect(
            await readThumbForProtocol(
                database as AppDatabase,
                join(dir, 'cache'),
                albumId,
                1,
                256,
            ),
        ).toBeNull()
    })

    it('pack 文件缺失时返回 null 且不抛错', async () => {
        const dir = await setup()
        await putThumb({
            database: database as AppDatabase,
            cacheRoot: join(dir, 'cache'),
            albumId,
            assetSeq: 1,
            size: 256,
            data: Buffer.from('fake-jpeg-bytes'),
            fingerprint: 'f',
        })
        unlinkSync(thumbPackPath(join(dir, 'cache'), 256))

        expect(
            await readThumbForProtocol(
                database as AppDatabase,
                join(dir, 'cache'),
                albumId,
                1,
                256,
            ),
        ).toBeNull()
    })
})

describe('媒体路由', () => {
    it('返回原图路径与 MIME', async () => {
        await prepareAlbumMedia()

        const response = await (engine as Engine).handle(
            request('getAssetMedia', { albumId, seq: '1' }),
        )

        expect(response.ok).toBe(true)
        if (response.ok) {
            const data = response.data as { root: string; path: string; mime: string }
            expect(data.mime).toBe('image/jpeg')
            expect(data.root).toBe(albumRoot)
            expect(data.path.endsWith(join('0000', '00000001.jpg'))).toBe(true)
        }
    })

    it('拒绝越出媒体根的 storage_key', async () => {
        await prepareAlbumMedia()
        database
            ?.prepare('UPDATE assets SET storage_key = ? WHERE album_id = ? AND seq = 1')
            .run('../../evil.jpg', albumId)

        const response = await (engine as Engine).handle(
            request('getAssetMedia', { albumId, seq: '1' }),
        )

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('NOT_FOUND')
        }
    })

    it('原图路由对不存在的资产返回 NOT_FOUND', async () => {
        await setup()

        const response = await (engine as Engine).handle(
            request('getAssetMedia', { albumId, seq: '999' }),
        )

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('NOT_FOUND')
        }
    })

    it('返回缩略图字节与 pack 版本', async () => {
        const thumb = await prepareAlbumMedia()

        const response = await (engine as Engine).handle(
            request('getAssetThumbnail', { albumId, seq: '1', size: '256' }),
        )

        expect(response.ok).toBe(true)
        if (response.ok) {
            const data = response.data as {
                bytes: Uint8Array | null
                revision: string
                fallback: boolean
                size: number
            }
            expect(data.bytes).toBeInstanceOf(Uint8Array)
            expect(Buffer.from(data.bytes as Uint8Array).equals(thumb)).toBe(true)
            expect(data.size).toBe(256)
            expect(data.fallback).toBe(false)
            expect(data.revision).not.toBe('missing')
        }
    })

    it('元信息查询只返回 pack 版本与回退标记', async () => {
        await prepareAlbumMedia()

        const response = await (engine as Engine).handle(
            request('getAssetThumbnail', { albumId, seq: '1', size: '1024' }, { meta: 'true' }),
        )

        expect(response.ok).toBe(true)
        if (response.ok) {
            const data = response.data as {
                bytes: Uint8Array | null
                revision: string
                fallback: boolean
                size: number
            }
            expect(data.bytes).toBeNull()
            expect(data.fallback).toBe(true)
            expect(data.revision).not.toBe('missing')
            // 元信息分支不返回字节，但必须回传实际命中档位。
            expect(data.size).toBeTypeOf('number')
        }
    })

    it('缩略图全部缺失时返回 NOT_FOUND', async () => {
        await setup()

        const response = await (engine as Engine).handle(
            request('getAssetThumbnail', { albumId, seq: '1', size: '256' }),
        )

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('NOT_FOUND')
        }
    })

    it('非法档位被契约校验拒绝', async () => {
        await setup()

        const response = await (engine as Engine).handle(
            request('getAssetThumbnail', { albumId, seq: '1', size: '999' }),
        )

        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('BAD_REQUEST')
        }
    })
})
