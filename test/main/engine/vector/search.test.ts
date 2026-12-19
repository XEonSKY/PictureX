import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { searchAlbumSemantics, quantizeVector } from '../../../../src/main/engine/vector/index.ts'
import {
    EMBEDDING_DIM,
    EMBEDDING_MODEL_ID,
    EMBEDDING_QUANT,
} from '../../../../src/main/engine/ai/embedding.ts'
import type { AppDatabase } from '../../../../src/main/engine/data/database'

function memoryDatabase(): AppDatabase {
    const handle = new DatabaseSync(':memory:')
    handle.exec(`
        CREATE TABLE assets (album_id TEXT, seq INTEGER, filename TEXT, deleted_at INTEGER);
        CREATE TABLE tags (album_id TEXT, id TEXT, name_key TEXT);
        CREATE TABLE asset_tags (album_id TEXT, asset_seq INTEGER, tag_id TEXT);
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

function axisVector(axis: number): Float32Array {
    const vector = new Float32Array(EMBEDDING_DIM)
    vector[axis] = 1
    return vector
}

/**
 * 造一个同时包含向量、文件名与标签的相册。
 *
 * @returns 数据库
 */
function seededDatabase(): AppDatabase {
    const database = memoryDatabase()
    const insertAsset = database.prepare('INSERT INTO assets VALUES (?, ?, ?, ?)')
    insertAsset.run('a', 1, 'sea-sunset.jpg', null)
    insertAsset.run('a', 2, 'cat.png', null)
    insertAsset.run('a', 3, 'beach.jpg', null)
    const insertVector = database.prepare('INSERT INTO asset_vectors VALUES (?,?,?,?,?,?,?)')
    for (const [seq, axis] of [
        [1, 0],
        [2, 1],
        [3, 2],
    ] as const) {
        insertVector.run(
            'a',
            seq,
            EMBEDDING_MODEL_ID,
            EMBEDDING_DIM,
            EMBEDDING_QUANT,
            quantizeVector(axisVector(axis)),
            seq,
        )
    }
    database.prepare('INSERT INTO tags VALUES (?,?,?)').run('a', 't1', 'sunset')
    database.prepare('INSERT INTO asset_tags VALUES (?,?,?)').run('a', 3, 't1')
    return database
}

const embedder = {
    embedText: async () => axisVector(0),
    embedImage: async () => axisVector(0),
    scoreLabels: () => [],
    dispose: () => undefined,
}

describe('语义检索', () => {
    it('按向量相似度排序并返回分数', async () => {
        const database = seededDatabase()
        const result = await searchAlbumSemantics({
            database,
            dataDir: '',
            albumId: 'a',
            query: 'sea',
            limit: 3,
            embedder,
        })
        expect(result.hits[0]?.seq).toBe(1)
        expect(result.hits[0]!.score).toBeGreaterThan(result.hits[1]!.score)
        expect(result.scores['1']).toBeGreaterThan(0)
        database.close()
    })

    it('标签命中会提升同分候选的顺序', async () => {
        const database = seededDatabase()
        const result = await searchAlbumSemantics({
            database,
            dataDir: '',
            albumId: 'a',
            query: 'sunset',
            limit: 3,
            embedder,
        })
        const order = result.hits.map((hit) => hit.seq)
        expect(order).toContain(3)
        expect(order[0]).toBe(1)
        database.close()
    })

    it('空白查询返回空结果', async () => {
        const database = seededDatabase()
        const result = await searchAlbumSemantics({
            database,
            dataDir: '',
            albumId: 'a',
            query: '   ',
            limit: 3,
            embedder,
        })
        expect(result.hits).toEqual([])
        database.close()
    })
})
