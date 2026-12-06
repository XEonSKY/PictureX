import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '@picturex/core/db'
import {
    decodeVectorChunk,
    encodeVectorChunk,
    isVectorChunkFile,
    VECTOR_CACHE_DIR,
    VECTOR_CACHE_MANIFEST,
} from '../../src/vector-cache/format.ts'
import { exportVectorCache } from '../../src/vector-cache/export.ts'
import {
    importVectorCache,
    readVectorCacheManifest,
    vectorCacheStatus,
} from '../../src/vector-cache/import.ts'

/** 测试用模型标识。 */
const MODEL_ID = 'clip-test'

/** 测试用向量维度。 */
const DIM = 4

/** 测试用量化方式。 */
const QUANT = 'int8'

/** 测试用相册 ID。 */
const ALBUM_ID = 'a1b2c3d4e5f6'

/** 临时目录，测试结束统一清理。 */
let tempDirs: string[] = []

/** 打开的数据库，测试结束统一关闭。 */
let databases: AppDatabase[] = []

/**
 * 创建临时目录并登记清理。
 *
 * @returns 临时目录路径
 */
function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-vcache-'))
    tempDirs.push(dir)
    return dir
}

/**
 * 在临时目录打开应用数据库并登记关闭。
 *
 * @param dir 临时目录
 * @returns 应用数据库
 */
function openDatabase(dir: string): AppDatabase {
    const database = openAppDatabase(join(dir, 'app.db'))
    databases.push(database)
    return database
}

/**
 * 构造测试向量。
 *
 * @param seq 资产序号
 * @returns 向量字节
 */
function vectorFor(seq: number): Buffer {
    return Buffer.from([seq, seq + 1, seq + 2, seq + 3].map((value) => value & 0xff))
}

/**
 * 插入一条未删除资产及其向量。
 *
 * @param database 应用数据库
 * @param seq 资产序号
 * @returns 无
 */
function seedAsset(database: AppDatabase, seq: number): void {
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
            ALBUM_ID,
            seq,
            seq.toString(16).padStart(8, '0'),
            'device01',
            `device01-${ALBUM_ID}-${String(seq)}`,
            `media/${String(seq)}.jpg`,
            `${String(seq)}.jpg`,
            'jpg',
            'image/jpeg',
            'image',
            Date.now(),
        )
    database
        .prepare(
            `INSERT INTO asset_vectors
                (album_id, asset_seq, model_id, dim, quant, vec, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ALBUM_ID, seq, MODEL_ID, DIM, QUANT, vectorFor(seq), 1000 + seq)
}

/**
 * 批量插入未删除资产。
 *
 * @param database 应用数据库
 * @param count 资产数量
 * @returns 无
 */
function seedAssets(database: AppDatabase, count: number): void {
    for (let seq = 1; seq <= count; seq += 1) {
        seedAsset(database, seq)
    }
}

/**
 * 列出缓存目录中的块文件。
 *
 * @param albumRoot 相册根目录
 * @returns 排序后的块文件名
 */
function listChunkFiles(albumRoot: string): string[] {
    return readdirSync(join(albumRoot, VECTOR_CACHE_DIR))
        .filter((file) => isVectorChunkFile(file))
        .sort()
}

/**
 * 读取块文件内容。
 *
 * @param albumRoot 相册根目录
 * @returns 文件名到内容的映射
 */
function readChunks(albumRoot: string): Map<string, Buffer> {
    const directory = join(albumRoot, VECTOR_CACHE_DIR)
    return new Map(
        listChunkFiles(albumRoot).map((file) => [file, readFileSync(join(directory, file))]),
    )
}

afterEach(() => {
    for (const database of databases) {
        database.close()
    }
    databases = []
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true })
    }
    tempDirs = []
})

describe('encodeVectorChunk / decodeVectorChunk', () => {
    it('f32 块编解码保持字节一致', () => {
        const vec = new Uint8Array(new Float32Array([0.5, -1.25, 2]).buffer)
        const buffer = encodeVectorChunk({
            quant: 'f32',
            dim: 3,
            entries: [{ seq: 7, vec }],
        })
        const decoded = decodeVectorChunk(buffer)
        expect(decoded.quant).toBe('f32')
        expect(decoded.dim).toBe(3)
        expect(decoded.entries).toHaveLength(1)
        expect(Buffer.from(decoded.entries[0]!.vec)).toEqual(Buffer.from(vec))
    })

    it('条目长度或块长度非法时抛出', () => {
        expect(() =>
            encodeVectorChunk({
                quant: 'int8',
                dim: 2,
                entries: [{ seq: 1, vec: new Uint8Array([1]) }],
            }),
        ).toThrow()
        const good = encodeVectorChunk({
            quant: 'int8',
            dim: 2,
            entries: [{ seq: 1, vec: new Uint8Array([1, 2]) }],
        })
        expect(() => decodeVectorChunk(good.subarray(0, good.length - 1))).toThrow()
    })
})

describe('exportVectorCache / importVectorCache', () => {
    it('导出后可在新库导入相同的向量字节', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 5)
        const albumRoot = createTempDir()
        const exported = await exportVectorCache({
            database: source,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            chunkSize: 2,
            now: 123456,
        })
        expect(exported.blocks).toBe(3)
        expect(exported.bytes).toBeGreaterThan(0)
        expect(exported.exportedAt).toBe(123456)
        expect(listChunkFiles(albumRoot)).toHaveLength(3)

        const manifest = readVectorCacheManifest(albumRoot)
        expect(manifest).toMatchObject({
            version: 1,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            chunkSize: 2,
            updatedAt: 123456,
        })
        expect(manifest?.blocks).toHaveLength(3)

        const target = openDatabase(createTempDir())
        const result = await importVectorCache({
            database: target,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            expected: { modelId: MODEL_ID, dim: DIM, quant: QUANT },
        })
        expect(result).toEqual({ imported: 5, skipped: 0, missing: 0 })

        const rows = target
            .prepare(
                `SELECT asset_seq AS seq, vec FROM asset_vectors
                 WHERE album_id = ? ORDER BY asset_seq ASC`,
            )
            .all(ALBUM_ID) as unknown as { seq: number; vec: Uint8Array }[]
        expect(rows.map((row) => Buffer.from(row.vec))).toEqual([1, 2, 3, 4, 5].map(vectorFor))
        expect(vectorCacheStatus(albumRoot)).toEqual({
            blocks: 3,
            bytes: exported.bytes,
            exportedAt: 123456,
        })
    })

    it('模型标识不匹配时不导入', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 3)
        const albumRoot = createTempDir()
        await exportVectorCache({
            database: source,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
        })

        const target = openDatabase(createTempDir())
        const result = await importVectorCache({
            database: target,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            expected: { modelId: 'other-model', dim: DIM, quant: QUANT },
        })
        expect(result).toEqual({ imported: 0, skipped: 0, missing: 0 })
        const count = target.prepare('SELECT COUNT(*) AS total FROM asset_vectors').get() as {
            total: number
        }
        expect(count.total).toBe(0)
    })

    it('块内容被篡改时跳过该块并计数', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 5)
        const albumRoot = createTempDir()
        await exportVectorCache({
            database: source,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            chunkSize: 2,
        })

        const manifest = readVectorCacheManifest(albumRoot)
        const files = listChunkFiles(albumRoot)
        expect(files.length).toBe(3)
        const tampered = files[0]!
        const block = manifest?.blocks.find((item) => item.file === tampered)
        expect(block).toBeDefined()
        const path = join(albumRoot, VECTOR_CACHE_DIR, tampered)
        const bytes = readFileSync(path)
        const last = bytes.length - 1
        bytes[last] = bytes[last]! ^ 0xff
        writeFileSync(path, bytes)

        const target = openDatabase(createTempDir())
        const result = await importVectorCache({
            database: target,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            expected: { modelId: MODEL_ID, dim: DIM, quant: QUANT },
        })
        expect(result.skipped).toBe(1)
        expect(result.missing).toBe(0)
        expect(result.imported).toBe(5 - block!.count)
        const count = target.prepare('SELECT COUNT(*) AS total FROM asset_vectors').get() as {
            total: number
        }
        expect(count.total).toBe(5 - block!.count)
    })

    it('重复导出幂等且清理不再引用的旧块', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 5)
        const albumRoot = createTempDir()
        const first = await exportVectorCache({
            database: source,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            chunkSize: 2,
            now: 1,
        })
        const before = readChunks(albumRoot)
        const second = await exportVectorCache({
            database: source,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            chunkSize: 2,
            now: 2,
        })
        const after = readChunks(albumRoot)
        expect(second.blocks).toBe(first.blocks)
        expect(second.bytes).toBe(first.bytes)
        expect([...after.keys()]).toEqual([...before.keys()])
        for (const [file, data] of after) {
            expect(data.equals(before.get(file) as Buffer)).toBe(true)
        }

        source
            .prepare('UPDATE assets SET deleted_at = ? WHERE album_id = ? AND seq = ?')
            .run(Date.now(), ALBUM_ID, 5)
        const third = await exportVectorCache({
            database: source,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            chunkSize: 2,
            now: 3,
        })
        expect(third.blocks).toBe(2)
        expect(listChunkFiles(albumRoot)).toHaveLength(2)
        expect(readVectorCacheManifest(albumRoot)?.blocks).toHaveLength(2)
    })

    it('清单损坏时返回 null 且不导入', async () => {
        const albumRoot = createTempDir()
        const database = openDatabase(createTempDir())
        seedAssets(database, 2)
        await exportVectorCache({
            database,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
        })
        writeFileSync(join(albumRoot, VECTOR_CACHE_DIR, VECTOR_CACHE_MANIFEST), '{ broken')

        expect(readVectorCacheManifest(albumRoot)).toBeNull()
        expect(vectorCacheStatus(albumRoot)).toBeNull()
        const result = await importVectorCache({
            database,
            albumRootPath: albumRoot,
            albumId: ALBUM_ID,
            expected: { modelId: MODEL_ID, dim: DIM, quant: QUANT },
        })
        expect(result).toEqual({ imported: 0, skipped: 0, missing: 0 })
    })
})
