import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
    countVectorStatus,
    dequantizeVector,
    getAlbumVectorIndex,
    invalidateAlbumVectorIndex,
    quantizeVector,
    searchVectorIndex,
    type AlbumVectorIndex,
} from '../../../../src/main/engine/vector/index.ts'
import { EMBEDDING_DIM } from '../../../../src/main/engine/ai/embedding.ts'
import type { AppDatabase } from '../../../../src/main/engine/data/database'

function unitVector(seed: number): Float32Array {
    const vector = new Float32Array(EMBEDDING_DIM)
    let state = seed
    const random = (): number => {
        state = (state * 1103515245 + 12345) % 2147483648
        return state / 2147483648
    }
    let norm = 0
    for (let index = 0; index < EMBEDDING_DIM; index += 1) {
        vector[index] = random() - 0.5
        norm += vector[index]! * vector[index]!
    }
    const length = Math.sqrt(norm)
    for (let index = 0; index < EMBEDDING_DIM; index += 1) {
        vector[index] = vector[index]! / length
    }
    return vector
}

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
        close: () => {
            handle.close()
        },
    } as unknown as AppDatabase
}

describe('向量量化', () => {
    it('int8 往返误差不超过量化步长', () => {
        const source = unitVector(7)
        const restored = dequantizeVector(quantizeVector(source))
        for (let index = 0; index < EMBEDDING_DIM; index += 1) {
            expect(Math.abs(restored[index]! - source[index]!)).toBeLessThanOrEqual(1 / 127)
        }
    })
})

describe('向量检索', () => {
    it('相同向量排第一且分数接近 1', () => {
        const target = unitVector(11)
        const matrix = new Int8Array(3 * EMBEDDING_DIM)
        const seqs = new Int32Array([10, 11, 12])
        const sources = [unitVector(1), target, unitVector(2)]
        for (let row = 0; row < sources.length; row += 1) {
            const bytes = quantizeVector(sources[row]!)
            for (let axis = 0; axis < EMBEDDING_DIM; axis += 1) {
                const value = bytes[axis]!
                matrix[row * EMBEDDING_DIM + axis] = value > 127 ? value - 256 : value
            }
        }
        const index: AlbumVectorIndex = { seqs, matrix, dim: EMBEDDING_DIM }
        const hits = searchVectorIndex(index, quantizeVector(target), 3)
        expect(hits[0]?.seq).toBe(11)
        expect(hits[0]?.score).toBeGreaterThan(0.99)
    })

    it('相册索引按序号升序并跳过已删除资产', () => {
        const database = memoryDatabase()
        database.prepare('INSERT INTO assets VALUES (?, ?, ?)').run('a', 1, null)
        database.prepare('INSERT INTO assets VALUES (?, ?, ?)').run('a', 2, 123)
        const bytes = quantizeVector(unitVector(3))
        for (const seq of [1, 2]) {
            database
                .prepare('INSERT INTO asset_vectors VALUES (?,?,?,?,?,?,?)')
                .run('a', seq, 'clip-vit-b32-q8-v1', EMBEDDING_DIM, 'int8', bytes, seq)
        }
        const index = getAlbumVectorIndex(database, 'a')
        expect(Array.from(index.seqs)).toEqual([1])
        const status = countVectorStatus(database, 'a')
        expect(status).toEqual({ indexed: 1, total: 1, stale: 0 })
        invalidateAlbumVectorIndex('a')
        database.close()
    })
})
