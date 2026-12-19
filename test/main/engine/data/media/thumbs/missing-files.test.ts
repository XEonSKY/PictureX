import { mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../../src/main/engine/data/database'
import { exportAssets } from '../../../../../../src/main/engine/exports'
import {
    getThumb,
    putThumb,
    thumbPackPath,
} from '../../../../../../src/main/engine/data/media/thumbs/cache.ts'
import { getThumbSafely } from '../../../../../../src/main/engine/data/media/thumbs/read.ts'
import { compactThumbPack } from '../../../../../../src/main/engine/data/media/thumbs/gc.ts'
import { ensureThumbPackIndex } from '../../../../../../src/main/engine/data/media/thumbs/integrity.ts'
import { listThumbEntries } from '../../../../../../src/main/engine/data/media/thumbs/pack.ts'
import { readThumbForProtocol } from '../../../../../../src/main/engine/data/media/thumbs/read.ts'
import { warmAlbumThumbnails } from '../../../../../../src/main/engine/data/media/thumbs/warm.ts'

/** 测试相册 ID。 */
const albumId = '0a1b2c3d4e5f'

/** 用例独占临时目录。 */
let workDir: string | undefined
/** 应用数据库。 */
let database: AppDatabase | undefined
/** 引擎数据目录。 */
let dataDir: string | undefined
/** 相册根目录。 */
let albumRoot: string | undefined

/**
 * 建立一致的测试现场：相册根里有一张真实图片，数据库里有一条资产。
 *
 * @returns 无
 */
async function setup(): Promise<void> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-missing-files-'))
    dataDir = join(workDir, 'data')
    albumRoot = join(workDir, 'album')
    mkdirSync(join(albumRoot, '0000'), { recursive: true })
    await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#336699' },
    })
        .jpeg()
        .toFile(join(albumRoot, '0000', '00000001.jpg'))
    database = openAppDatabase(join(dataDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, ?, '缺失用例', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId, albumRoot)
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, sha256, added_at)
             VALUES (?, 1, '00000001', '7a3f91c2', '7a3f91c2-0a1b2c3d4e5f-00000001',
                '0000/00000001.jpg', '00000001.jpg', 'jpg', 'image/jpeg', 'image', 1, 'abc', 1)`,
        )
        .run(albumId)
}

afterEach(() => {
    vi.restoreAllMocks()
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
        dataDir = undefined
        albumRoot = undefined
    }
})

/**
 * 读取当前测试现场的缓存根。
 *
 * @returns 缓存根绝对路径
 */
function cacheRoot(): string {
    return join(dataDir as string, 'cache')
}

/**
 * 写入一份真实的 256 档缩略图并落库。
 *
 * @returns pack 绝对路径
 */
async function putRealThumb(): Promise<string> {
    const db = database as AppDatabase
    const jpeg = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#ff8800' },
    })
        .jpeg()
        .toBuffer()
    await putThumb({
        database: db,
        cacheRoot: cacheRoot(),
        albumId,
        assetSeq: 1,
        size: 256,
        data: jpeg,
        fingerprint: 'fp',
    })
    return thumbPackPath(cacheRoot(), 256)
}

/**
 * 读取指定档位的索引状态。
 *
 * @param size 档位
 * @returns 状态字符串；没有索引行时为 null
 */
function thumbState(size: 256): string | null {
    const row = (database as AppDatabase)
        .prepare(
            'SELECT state FROM thumbs.thumb_index WHERE album_id = ? AND asset_seq = 1 AND size = ?',
        )
        .get(albumId, size) as { state: string } | undefined
    return row?.state ?? null
}

describe('缩略图缓存缺失后的容错', () => {
    it('整个 pack 被删后读取返回 null，并能在预热后重建', async () => {
        await setup()
        const pack = await putRealThumb()
        // 缩略图已迁到 thumbs/packs：直接删真实 pack，而不是旧的 cache 目录。
        expect(pack).toContain(join('thumbs', 'packs'))
        rmSync(pack, { recursive: false, force: true })

        expect(await getThumb(database as AppDatabase, cacheRoot(), albumId, 1, 256)).toBeNull()
        expect(
            await readThumbForProtocol(database as AppDatabase, cacheRoot(), albumId, 1, 256),
        ).toBeNull()
        expect(thumbState(256)).toBe('pending')

        const warmed = await warmAlbumThumbnails({
            database: database as AppDatabase,
            dataDir: dataDir as string,
            albumId,
            size: 256,
        })
        expect(warmed.queued).toBe(1)
        expect(thumbState(256)).toBe('ready')
        expect(statSync(pack).isFile()).toBe(true)

        const result = await readThumbForProtocol(
            database as AppDatabase,
            cacheRoot(),
            albumId,
            1,
            256,
        )
        expect(result?.data.length).toBeGreaterThan(0)
        expect(result?.fallback).toBe(false)
    })

    it('单个 pack 文件被删后索引被打回待生成，不抛异常', async () => {
        await setup()
        const pack = await putRealThumb()
        unlinkSync(pack)

        // 用容错读取路径：pack 被删时把索引打回 pending，并由调用方得到 null。
        expect(
            await getThumbSafely(database as AppDatabase, cacheRoot(), albumId, 1, 256),
        ).toBeNull()
        expect(thumbState(256)).toBe('pending')
        expect(ensureThumbPackIndex(database as AppDatabase, cacheRoot(), 256).usable).toBe(false)
    })

    it('pack 被截断时按损坏处理：不抛错、清理坏文件并标记待重建', async () => {
        await setup()
        const pack = await putRealThumb()
        writeFileSync(pack, Buffer.from('PXTHUMB1'))
        // 只剩魔数头的文件读不出任何条目。
        expect(await listThumbEntries(pack)).toEqual([])
        expect(
            await readThumbForProtocol(database as AppDatabase, cacheRoot(), albumId, 1, 256),
        ).toBeNull()
        expect(thumbState(256)).toBe('pending')

        // 回收流程遇到坏 pack 不能抛异常。
        await expect(
            compactThumbPack(database as AppDatabase, cacheRoot(), 256),
        ).resolves.toBeDefined()
        expect(statSync(pack, { throwIfNoEntry: false })).toBeUndefined()

        const warmed = await warmAlbumThumbnails({
            database: database as AppDatabase,
            dataDir: dataDir as string,
            albumId,
            size: 256,
        })
        expect(warmed.queued).toBe(1)
        expect(
            (await readThumbForProtocol(database as AppDatabase, cacheRoot(), albumId, 1, 256))
                ?.data.length,
        ).toBeGreaterThan(0)
    })

    it('同一档位连续缺失只记一条日志', async () => {
        await setup()
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const first = ensureThumbPackIndex(database as AppDatabase, cacheRoot(), 256)
        const second = ensureThumbPackIndex(database as AppDatabase, cacheRoot(), 256)
        expect(first.usable).toBe(false)
        expect(second.usable).toBe(false)
        const thumbLogs = warn.mock.calls.filter((call) => String(call[0]).includes('缩略图 pack'))
        expect(thumbLogs).toHaveLength(1)
    })
})

describe('导出的缺失文件容错', () => {
    it('媒体根为相册文件夹本身，导出正常读取源文件', async () => {
        await setup()
        const result = await exportAssets({
            database: database as AppDatabase,
            albumId,
            targetDir: join(workDir as string, 'exported-root'),
        })
        expect(result).toEqual({ exported: 1, failed: 0, total: 1 })
    })

    it('原文件被截断为 0 字节时按缺失跳过', async () => {
        await setup()
        writeFileSync(join(albumRoot as string, '0000', '00000001.jpg'), Buffer.alloc(0))
        const result = await exportAssets({
            database: database as AppDatabase,
            albumId,
            targetDir: join(workDir as string, 'exported-empty'),
        })
        expect(result).toEqual({ exported: 0, failed: 1, total: 1 })
    })

    it('原文件被删后只计数失败，不抛异常也不阻塞其它行', async () => {
        await setup()
        const root = albumRoot as string
        unlinkSync(join(root, '0000', '00000001.jpg'))
        const result = await exportAssets({
            database: database as AppDatabase,
            albumId,
            targetDir: join(workDir as string, 'exported'),
        })
        expect(result).toEqual({ exported: 0, failed: 1, total: 1 })
    })
})
