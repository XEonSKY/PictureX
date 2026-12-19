import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import {
    closeAllAlbumDatabases,
    openAlbumVectorsDatabase,
} from '../../../../src/main/engine/data/album'
import { exportVectorCache } from '../../../../src/main/engine/vector-cache/export.ts'
import {
    importVectorCache,
    readVectorCacheMeta,
    vectorCacheStatus,
} from '../../../../src/main/engine/vector-cache/import.ts'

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
 * 读取相册向量库中的全部资产序号。
 *
 * @param dataDir 相册数据目录
 * @returns 排序后的序号
 */
function exportedSeqs(dataDir: string): number[] {
    const rows = openAlbumVectorsDatabase(dataDir)
        .prepare('SELECT seq FROM vectors ORDER BY seq ASC')
        .all() as unknown as { seq: number }[]
    return rows.map((row) => row.seq)
}

afterEach(() => {
    for (const database of databases) {
        database.close()
    }
    databases = []
    closeAllAlbumDatabases()
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true })
    }
    tempDirs = []
})

describe('exportVectorCache / importVectorCache', () => {
    it('导出到相册 vectors.db 后可在新库导入相同的向量字节', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 5)
        const dataDir = join(createTempDir(), '.px')
        const exported = await exportVectorCache({
            database: source,
            dataDir,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            preprocess: 'center-crop',
            labelSetVersion: 3,
            now: 123456,
        })
        expect(exported.vectors).toBe(5)
        expect(exported.bytes).toBe(5 * DIM)
        expect(exported.exportedAt).toBe(123456)
        expect(exportedSeqs(dataDir)).toEqual([1, 2, 3, 4, 5])

        expect(readVectorCacheMeta(dataDir)).toMatchObject({
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            preprocess: 'center-crop',
            labelSetVersion: 3,
            updatedAt: 123456,
            count: 5,
        })

        const target = openDatabase(createTempDir())
        const result = await importVectorCache({
            database: target,
            dataDir,
            albumId: ALBUM_ID,
            expected: { modelId: MODEL_ID, dim: DIM, quant: QUANT },
        })
        expect(result).toEqual({ imported: 5 })

        const rows = target
            .prepare(
                `SELECT asset_seq AS seq, vec FROM asset_vectors
                 WHERE album_id = ? ORDER BY asset_seq ASC`,
            )
            .all(ALBUM_ID) as unknown as { seq: number; vec: Uint8Array }[]
        expect(rows.map((row) => Buffer.from(row.vec))).toEqual([1, 2, 3, 4, 5].map(vectorFor))
        expect(vectorCacheStatus(dataDir)).toEqual({
            vectors: 5,
            bytes: exported.bytes,
            exportedAt: 123456,
        })
    })

    it('模型标识或预处理不匹配时不导入', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 3)
        const dataDir = join(createTempDir(), '.px')
        await exportVectorCache({
            database: source,
            dataDir,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            preprocess: 'center-crop',
        })

        const target = openDatabase(createTempDir())
        expect(
            await importVectorCache({
                database: target,
                dataDir,
                albumId: ALBUM_ID,
                expected: { modelId: 'other-model', dim: DIM, quant: QUANT },
            }),
        ).toEqual({ imported: 0 })
        expect(
            await importVectorCache({
                database: target,
                dataDir,
                albumId: ALBUM_ID,
                expected: { modelId: MODEL_ID, dim: DIM, quant: QUANT, preprocess: 'stretch' },
            }),
        ).toEqual({ imported: 0 })
        const count = target.prepare('SELECT COUNT(*) AS total FROM asset_vectors').get() as {
            total: number
        }
        expect(count.total).toBe(0)
    })

    it('重复导出覆盖旧内容且跳过已删除资产', async () => {
        const source = openDatabase(createTempDir())
        seedAssets(source, 5)
        const dataDir = join(createTempDir(), '.px')
        const first = await exportVectorCache({
            database: source,
            dataDir,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            now: 1,
        })
        const second = await exportVectorCache({
            database: source,
            dataDir,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            now: 2,
        })
        expect(second.vectors).toBe(first.vectors)
        expect(second.bytes).toBe(first.bytes)
        expect(exportedSeqs(dataDir)).toEqual([1, 2, 3, 4, 5])

        source
            .prepare('UPDATE assets SET deleted_at = ? WHERE album_id = ? AND seq = ?')
            .run(Date.now(), ALBUM_ID, 5)
        const third = await exportVectorCache({
            database: source,
            dataDir,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
            now: 3,
        })
        expect(third.vectors).toBe(4)
        expect(exportedSeqs(dataDir)).toEqual([1, 2, 3, 4])
        expect(readVectorCacheMeta(dataDir)?.count).toBe(4)
    })

    it('向量库缺失或元信息不完整时状态为 null 且不导入', async () => {
        const dataDir = join(createTempDir(), '.px')
        const database = openDatabase(createTempDir())
        seedAssets(database, 2)
        expect(readVectorCacheMeta(dataDir)).toBeNull()
        expect(vectorCacheStatus(dataDir)).toBeNull()
        expect(
            await importVectorCache({
                database,
                dataDir,
                albumId: ALBUM_ID,
                expected: { modelId: MODEL_ID, dim: DIM, quant: QUANT },
            }),
        ).toEqual({ imported: 0 })

        await exportVectorCache({
            database,
            dataDir,
            albumId: ALBUM_ID,
            modelId: MODEL_ID,
            dim: DIM,
            quant: QUANT,
        })
        const vectorsDb = openAlbumVectorsDatabase(dataDir)
        vectorsDb.prepare("DELETE FROM vector_meta WHERE key = 'dim'").run()
        expect(readVectorCacheMeta(dataDir)).toBeNull()
        expect(vectorCacheStatus(dataDir)).toBeNull()
    })
})
