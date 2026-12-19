import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import { EMBEDDING_DIM } from '../../../../src/main/engine/ai/embedding.ts'
import {
    invalidateAlbumVectorIndex,
    quantizeVector,
    writeAssetVector,
} from '../../../../src/main/engine/vector/index.ts'
import {
    findSimilarAssets,
    resolveSimilarReason,
} from '../../../../src/main/engine/vector/similar.ts'

/** 测试相册 ID。 */
const ALBUM_ID = 'a1b2c3d4e5f6'

/** 打开的内存数据库，测试结束统一关闭。 */
let database: AppDatabase | undefined

afterEach(() => {
    invalidateAlbumVectorIndex()
    database?.close()
    database = undefined
})

/**
 * 打开带完整迁移的内存应用数据库。
 *
 * @returns 应用数据库
 */
function openMemoryDatabase(): AppDatabase {
    database = openAppDatabase(':memory:')
    return database
}

/**
 * 写入一张未删除的资产行，只填迁移要求的必填列。
 *
 * @param db 应用数据库
 * @param seq 资产序号
 * @returns 无
 */
function insertAsset(db: AppDatabase, seq: number): void {
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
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
        seq,
    )
}

/**
 * 构造单轴单位向量。
 *
 * @param axis 分量下标
 * @returns 单位向量
 */
function axisVector(axis: number): Float32Array {
    const vector = new Float32Array(EMBEDDING_DIM)
    vector[axis] = 1
    return vector
}

describe('相似检索走真实写库路径', () => {
    it('索引写入后能检索到相似资产', () => {
        const db = openMemoryDatabase()
        for (const seq of [1, 2, 3, 4]) {
            insertAsset(db, seq)
        }
        // 与生产完全一致的写入函数：先量化再落库。
        writeAssetVector(db, ALBUM_ID, 1, quantizeVector(axisVector(0)))
        writeAssetVector(db, ALBUM_ID, 2, quantizeVector(axisVector(0)))
        writeAssetVector(db, ALBUM_ID, 3, quantizeVector(axisVector(1)))
        writeAssetVector(db, ALBUM_ID, 4, quantizeVector(axisVector(2)))
        invalidateAlbumVectorIndex()

        const hits = findSimilarAssets(db, { albumId: ALBUM_ID, seq: 1, limit: 5 })
        expect(hits.map((hit) => hit.seq)).toEqual([2, 3, 4])
    })

    it('相册没有向量索引时返回空数组', () => {
        const db = openMemoryDatabase()
        insertAsset(db, 1)
        invalidateAlbumVectorIndex()
        expect(findSimilarAssets(db, { albumId: ALBUM_ID, seq: 1 })).toEqual([])
    })
})
describe('相似检索空结果原因', () => {
    it('相册没有向量索引时为 no-index', () => {
        const db = openMemoryDatabase()
        insertAsset(db, 1)
        invalidateAlbumVectorIndex()
        expect(resolveSimilarReason(db, { albumId: ALBUM_ID, seq: 1 })).toBe('no-index')
    })

    it('相册有索引但查询资产没有向量时为 not-indexed', () => {
        const db = openMemoryDatabase()
        insertAsset(db, 1)
        insertAsset(db, 2)
        writeAssetVector(db, ALBUM_ID, 1, quantizeVector(axisVector(0)))
        invalidateAlbumVectorIndex()
        expect(resolveSimilarReason(db, { albumId: ALBUM_ID, seq: 2 })).toBe('not-indexed')
    })

    it('查询资产有向量时为 ok', () => {
        const db = openMemoryDatabase()
        insertAsset(db, 1)
        writeAssetVector(db, ALBUM_ID, 1, quantizeVector(axisVector(0)))
        invalidateAlbumVectorIndex()
        expect(resolveSimilarReason(db, { albumId: ALBUM_ID, seq: 1 })).toBe('ok')
        expect(findSimilarAssets(db, { albumId: ALBUM_ID, seq: 1 })).toEqual([])
    })
})
