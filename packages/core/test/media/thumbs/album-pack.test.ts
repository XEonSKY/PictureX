import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../src/database/index.ts'
import type { ComputePool } from '../../../src/jobs/compute-pool.ts'
import { analyzeAssets } from '../../../src/media/analyze-task.ts'
import {
    albumThumbDir,
    albumThumbIndexPath,
    albumThumbPackPath,
    albumThumbStats,
    flushAlbumThumbIndex,
    putAlbumThumb,
    readAlbumThumb,
} from '../../../src/media/thumbs/album-pack.ts'
import { readAlbumThumbFallback } from '../../../src/media/thumbs/read.ts'

/** pack 魔数长度，用于定位首条数据。 */
const magicLength = 8

let albumRoot: string | undefined

/**
 * 创建临时相册根目录。
 *
 * @returns 相册根绝对路径
 */
function setup(): string {
    albumRoot = mkdtempSync(join(tmpdir(), 'picturex-album-pack-'))
    return albumRoot
}

afterEach(() => {
    if (albumRoot) {
        rmSync(albumRoot, { recursive: true, force: true })
        albumRoot = undefined
    }
})

describe('相册携带缩略图路径', () => {
    it('目录与文件路径固定在相册根的 thumbs 下', () => {
        const root = setup()

        expect(albumThumbDir(root)).toBe(join(root, '.px', 'thumbs'))
        expect(albumThumbPackPath(root)).toBe(join(root, '.px', 'thumbs', 'tiny.pack'))
        expect(albumThumbIndexPath(root)).toBe(join(root, '.px', 'thumbs', 'tiny.index.json'))
    })
})

describe('相册携带缩略图读写', () => {
    it('写入后可读回同一份字节', () => {
        const root = setup()
        const data = Buffer.from('tiny-thumb-bytes-1')

        putAlbumThumb({ albumRoot: root, seq: 7, data, fingerprint: 'fp-1', now: 1000 })

        const read = readAlbumThumb(root, 7)
        expect(read?.equals(data)).toBe(true)
        expect(readAlbumThumb(root, 7, 'fp-1')?.equals(data)).toBe(true)
        const stats = albumThumbStats(root)
        expect(stats.entries).toBe(1)
        expect(stats.bytes).toBe(magicLength + 4 + data.length)
    })

    it('指纹不符时返回 null', () => {
        const root = setup()

        putAlbumThumb({
            albumRoot: root,
            seq: 3,
            data: Buffer.from('tiny-thumb-bytes-3'),
            fingerprint: 'old-fingerprint',
        })

        expect(readAlbumThumb(root, 3, 'new-fingerprint')).toBeNull()
        expect(readAlbumThumb(root, 3, 'old-fingerprint')).not.toBeNull()
    })

    it('索引缺失时返回 null 且不抛错', () => {
        const root = setup()

        putAlbumThumb({ albumRoot: root, seq: 1, data: Buffer.from('x'), fingerprint: 'fp' })
        flushAlbumThumbIndex(root)
        rmSync(albumThumbIndexPath(root), { force: true })

        expect(readAlbumThumb(root, 1)).toBeNull()
        expect(albumThumbStats(root).entries).toBe(0)
    })

    it('索引损坏时返回 null 且不抛错', () => {
        const root = setup()

        putAlbumThumb({
            albumRoot: root,
            seq: 2,
            data: Buffer.from('tiny-thumb-bytes-2'),
            fingerprint: 'fp',
        })
        writeFileSync(albumThumbIndexPath(root), '{ not json')

        expect(readAlbumThumb(root, 2)).toBeNull()
    })

    it('pack 数据被篡改导致 CRC 失败时返回 null', () => {
        const root = setup()

        putAlbumThumb({
            albumRoot: root,
            seq: 5,
            data: Buffer.from('tiny-thumb-bytes-5'),
            fingerprint: 'fp',
        })
        const packPath = albumThumbPackPath(root)
        const pack = Buffer.from(readFileSync(packPath))
        const dataOffset = magicLength + 4
        pack[dataOffset] = (pack[dataOffset] as number) ^ 0xff
        writeFileSync(packPath, pack)

        expect(readAlbumThumb(root, 5)).toBeNull()
    })

    it('同一序号重复写入以新条目为准', () => {
        const root = setup()
        const first = Buffer.from('first-thumb-bytes')
        const second = Buffer.from('second-thumb-bytes-longer')

        putAlbumThumb({ albumRoot: root, seq: 9, data: first, fingerprint: 'fp-1', now: 1 })
        putAlbumThumb({ albumRoot: root, seq: 9, data: second, fingerprint: 'fp-2', now: 2 })

        expect(readAlbumThumb(root, 9)?.equals(second)).toBe(true)
        expect(albumThumbStats(root).entries).toBe(1)
        // 旧字节保留在 pack 中，由后续回收处理。
        expect(statSync(albumThumbPackPath(root)).size).toBe(
            magicLength + 4 + first.length + 4 + second.length,
        )
    })

    it('分析完成后 64 档随相册携带，可在无本地缓存时兜底读取', async () => {
        const workDir = mkdtempSync(join(tmpdir(), 'picturex-album-pack-analyze-'))
        const root = join(workDir, 'album')
        mkdirSync(root, { recursive: true })
        const database: AppDatabase = openAppDatabase(join(workDir, 'app.db'))
        try {
            database
                .prepare(
                    `INSERT INTO albums (id, root_path, name, format_version)
                     VALUES (?, ?, '测试', 1)`,
                )
                .run('0a1b2c3d4e5f', root)
            database
                .prepare(
                    `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id,
                        storage_key, filename, ext, mime, kind, size, added_at)
                     VALUES (?, 1, '00000001', '7a3f91c2', '7a3f91c2-0a1b2c3d4e5f-00000001',
                        '0000/00000001.jpg', '00000001.jpg', 'jpg', 'image/jpeg', 'image', 1, 1)`,
                )
                .run('0a1b2c3d4e5f')
            const pool = {
                concurrency: 1,
                run: async () => ({
                    thumb: new Uint8Array([1, 2, 3]),
                    thumbSmall: Buffer.from('carried-64'),
                    phash: null,
                    lqip: null,
                    width: 0,
                    height: 0,
                    orientation: 1,
                }),
            } as unknown as ComputePool

            await analyzeAssets({
                database,
                cacheRoot: join(workDir, 'cache'),
                mediaRoot: join(root, 'media'),
                albumId: '0a1b2c3d4e5f',
                seqs: [1],
                pool,
            })

            expect(readAlbumThumb(root, 1)?.toString()).toBe('carried-64')
            const fallback = readAlbumThumbFallback(root, 1)
            expect(fallback?.fallback).toBe(true)
            expect(fallback?.revision.startsWith('album:')).toBe(true)
            expect(fallback?.data.toString()).toBe('carried-64')
            expect(readAlbumThumbFallback(root, 2)).toBeNull()
        } finally {
            database.close()
            rmSync(workDir, { recursive: true, force: true })
        }
    })

    it('相册根缺失时报错且不新建目录', () => {
        const root = join(setup(), 'missing-album')

        expect(() =>
            putAlbumThumb({
                albumRoot: root,
                seq: 1,
                data: Buffer.from('x'),
                fingerprint: 'fp',
            }),
        ).toThrow()
        expect(existsSync(albumThumbDir(root))).toBe(false)
    })

    it('索引原子写，落盘后不残留临时文件', () => {
        const root = setup()

        putAlbumThumb({
            albumRoot: root,
            seq: 4,
            data: Buffer.from('tiny-thumb-bytes-4'),
            fingerprint: 'fp',
        })
        // 索引是批量合并写入的，断言落盘结果前先刷盘。
        expect(flushAlbumThumbIndex(root)).toBe(1)

        expect(existsSync(`${albumThumbIndexPath(root)}.tmp`)).toBe(false)
        const index = JSON.parse(readFileSync(albumThumbIndexPath(root), 'utf8')) as {
            version: number
            items: Record<
                string,
                { offset: number; length: number; crc32: number; fingerprint: string }
            >
        }
        expect(index.version).toBe(1)
        const item = index.items['4']
        expect(item?.fingerprint).toBe('fp')
        expect(item?.length).toBe(Buffer.from('tiny-thumb-bytes-4').length)
    })
})
