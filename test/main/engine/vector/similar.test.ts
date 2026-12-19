import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { findSimilarAssets } from '../../../../src/main/engine/vector/similar.ts'
import {
    invalidateAlbumVectorIndex,
    quantizeVector,
} from '../../../../src/main/engine/vector/index.ts'
import {
    EMBEDDING_DIM,
    EMBEDDING_MODEL_ID,
    EMBEDDING_QUANT,
} from '../../../../src/main/engine/ai/embedding.ts'
import type { AppDatabase } from '../../../../src/main/engine/data/database'

/**
 * 构造只含检索所需列的内存数据库。
 *
 * @returns 应用数据库
 */
function memoryDatabase(): AppDatabase {
    const handle = new DatabaseSync(':memory:')
    handle.exec(`
        CREATE TABLE assets (album_id TEXT, seq INTEGER, deleted_at INTEGER);
        CREATE TABLE asset_vectors (
            album_id TEXT, asset_seq INTEGER, model_id TEXT, dim INTEGER,
            quant TEXT, vec BLOB, updated_at INTEGER, PRIMARY KEY (album_id, asset_seq)
        );
    `)
    return {
        handle,
        path: ':memory:',
        prepare: (sql: string) => handle.prepare(sql),
        transaction: <T>(fn: () => T): T => fn(),
        close: () => handle.close(),
    } as unknown as AppDatabase
}

/**
 * 构造单轴基向量：一个分量为 1，其余为 0。
 *
 * @param axis 分量下标
 * @returns 单位向量
 */
function axisVector(axis: number): Float32Array {
    const vector = new Float32Array(EMBEDDING_DIM)
    vector[axis] = 1
    return vector
}

/**
 * 构造双轴混合单位向量。
 *
 * @param axis 第一分量下标
 * @param weight 第一分量权重
 * @param other 第二分量下标
 * @returns 单位向量
 */
function blendVector(axis: number, weight: number, other: number): Float32Array {
    const vector = new Float32Array(EMBEDDING_DIM)
    vector[axis] = weight
    vector[other] = Math.sqrt(1 - weight * weight)
    return vector
}

/**
 * 写入一张资产。
 *
 * @param database 数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 无
 */
function insertAsset(database: AppDatabase, albumId: string, seq: number): void {
    database.prepare('INSERT INTO assets VALUES (?, ?, ?)').run(albumId, seq, null)
}

/**
 * 写入一张资产的量化向量。
 *
 * @param database 数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param vector 单位向量
 * @returns 无
 */
function insertVector(
    database: AppDatabase,
    albumId: string,
    seq: number,
    vector: Float32Array,
): void {
    database
        .prepare('INSERT INTO asset_vectors VALUES (?,?,?,?,?,?,?)')
        .run(
            albumId,
            seq,
            EMBEDDING_MODEL_ID,
            EMBEDDING_DIM,
            EMBEDDING_QUANT,
            quantizeVector(vector),
            seq,
        )
}

/**
 * 造一个正交向量相册：seq 1 为查询，seq 2 与它同向，seq 3 部分相似，seq 4/5 正交，seq 6 没有向量。
 *
 * @returns 数据库
 */
function seededDatabase(): AppDatabase {
    const database = memoryDatabase()
    for (const seq of [1, 2, 3, 4, 5, 6]) {
        insertAsset(database, 'a', seq)
    }
    insertVector(database, 'a', 1, axisVector(0))
    insertVector(database, 'a', 2, axisVector(0))
    insertVector(database, 'a', 3, blendVector(0, 0.6, 1))
    insertVector(database, 'a', 4, axisVector(1))
    insertVector(database, 'a', 5, axisVector(2))
    return database
}

beforeEach(() => {
    invalidateAlbumVectorIndex()
})

afterEach(() => {
    invalidateAlbumVectorIndex()
})

describe('相似图片检索', () => {
    it('排除查询资产自身并按相似度降序返回', () => {
        const database = seededDatabase()
        const hits = findSimilarAssets(database, { albumId: 'a', seq: 1, limit: 5 })
        const order = hits.map((hit) => hit.seq)
        expect(order).toEqual([2, 3, 4, 5])
        expect(order).not.toContain(1)
        expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score)
        expect(hits[1]!.score).toBeGreaterThan(hits[2]!.score)
        expect(hits[1]!.score).toBeCloseTo(0.6, 2)
        database.close()
    })

    it('分数保留四位小数', () => {
        const database = seededDatabase()
        const hits = findSimilarAssets(database, { albumId: 'a', seq: 1 })
        expect(hits.length).toBeGreaterThan(0)
        for (const hit of hits) {
            expect(hit.score).toBe(Number(hit.score.toFixed(4)))
        }
        database.close()
    })

    it('limit 生效且默认返回全部可用候选', () => {
        const database = seededDatabase()
        expect(findSimilarAssets(database, { albumId: 'a', seq: 1, limit: 1 })).toHaveLength(1)
        expect(findSimilarAssets(database, { albumId: 'a', seq: 1, limit: 2 })).toHaveLength(2)
        expect(findSimilarAssets(database, { albumId: 'a', seq: 1, limit: 0 })).toHaveLength(1)
        expect(findSimilarAssets(database, { albumId: 'a', seq: 1, limit: 999 })).toHaveLength(4)
        database.close()
    })

    it('资产没有向量时返回空数组', () => {
        const database = seededDatabase()
        expect(findSimilarAssets(database, { albumId: 'a', seq: 6 })).toEqual([])
        expect(findSimilarAssets(database, { albumId: 'a', seq: 404 })).toEqual([])
        database.close()
    })

    it('相册没有向量时返回空数组', () => {
        const database = seededDatabase()
        insertAsset(database, 'b', 1)
        expect(findSimilarAssets(database, { albumId: 'b', seq: 1 })).toEqual([])
        database.close()
    })

    it('单个向量的相册只返回空结果', () => {
        const database = memoryDatabase()
        insertAsset(database, 'solo', 7)
        insertVector(database, 'solo', 7, axisVector(3))
        expect(findSimilarAssets(database, { albumId: 'solo', seq: 7 })).toEqual([])
        database.close()
    })
})
