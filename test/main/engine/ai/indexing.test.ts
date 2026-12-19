import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import { applyAssetTags, getAssetTags } from '../../../../src/main/engine/data/tags'
import { EMBEDDING_DIM, type ClipEmbedder } from '../../../../src/main/engine/ai/embedding.ts'
import { indexAlbumAssets } from '../../../../src/main/engine/ai/indexing.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建带最小相册与若干资产的临时数据库。
 *
 * @param assetCount 资产数量
 * @returns 数据目录
 */
function setup(assetCount: number): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-indexing-'))
    const root = join(workDir, 'album')
    mkdirSync(root, { recursive: true })

    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version)
             VALUES (?, ?, ?, ?)`,
        )
        .run(albumId, root, '索引测试', 2)
    const insert = database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at)
         VALUES (?, ?, ?, '7a3f91c2', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1)`,
    )
    for (let seq = 1; seq <= assetCount; seq += 1) {
        const hex = seq.toString(16).padStart(8, '0')
        insert.run(albumId, seq, hex, `7a3f91c2-${albumId}-${hex}`, `0000/${hex}.jpg`, `${hex}.jpg`)
    }
    return workDir
}

/**
 * 构造假嵌入器，避免加载真实模型。
 *
 * @param onEmbed 每次图像前向时的回调
 * @returns 假嵌入器
 */
function fakeEmbedder(onEmbed?: () => void): ClipEmbedder {
    return {
        embedImage: async () => {
            onEmbed?.()
            const vector = new Float32Array(EMBEDDING_DIM)
            vector[0] = 1
            return vector
        },
        embedText: async () => new Float32Array(EMBEDDING_DIM),
        scoreLabels: () => [{ label: 'cat', score: 0.9 }],
        dispose: () => undefined,
    }
}

/**
 * 读取已写入的向量行数。
 *
 * @param db 应用数据库
 * @returns 向量行数
 */
function countVectors(db: AppDatabase): number {
    const row = db
        .prepare('SELECT COUNT(*) AS count FROM asset_vectors WHERE album_id = ?')
        .get(albumId) as { count: number } | undefined
    return row?.count ?? 0
}

describe('相册 AI 索引进度与取消', () => {
    it('按资产逐条回调 progress 并回传实际设备', async () => {
        const root = setup(3)
        const db = database as AppDatabase
        const calls: Array<{ done: number; total: number }> = []
        const result = await indexAlbumAssets({
            database: db,
            dataDir: root,
            albumId,
            limit: 10,
            embedder: fakeEmbedder(),
            device: 'dml',
            onProgress: (done, total) => {
                calls.push({ done, total })
            },
        })
        expect(calls.map((entry) => entry.done)).toEqual([1, 2, 3])
        expect(calls.every((entry) => entry.total === 3)).toBe(true)
        expect(result).toMatchObject({
            tagged: 3,
            indexed: 3,
            skipped: 0,
            failed: 0,
            stopped: false,
            device: 'dml',
        })
        expect(countVectors(db)).toBe(3)
    })

    it('AI 打标只补充标签，保留用户手打标签', async () => {
        const root = setup(1)
        const db = database as AppDatabase
        applyAssetTags(db, albumId, 1, ['自定义'])

        await indexAlbumAssets({
            database: db,
            dataDir: root,
            albumId,
            limit: 10,
            embedder: fakeEmbedder(),
            device: 'dml',
        })

        expect(
            getAssetTags(db, albumId, 1)
                .map((tag) => tag.name)
                .sort(),
        ).toEqual(['cat', '自定义'].sort())
        expect(countVectors(db)).toBe(1)
    })

    it('取消信号命中后停止后续资产并保留已写入的向量', async () => {
        const root = setup(4)
        const db = database as AppDatabase
        const controller = new AbortController()
        let embeds = 0
        const calls: number[] = []
        const result = await indexAlbumAssets({
            database: db,
            dataDir: root,
            albumId,
            limit: 10,
            embedder: fakeEmbedder(() => {
                embeds += 1
                if (embeds >= 2) {
                    controller.abort()
                }
            }),
            device: 'dml',
            signal: controller.signal,
            onProgress: (done) => {
                calls.push(done)
            },
        })
        expect(result.stopped).toBe(true)
        expect(result.indexed).toBe(2)
        expect(calls).toEqual([1, 2])
        expect(countVectors(db)).toBe(2)
    })

    it('进入时已取消则不处理任何资产', async () => {
        const root = setup(2)
        const db = database as AppDatabase
        const controller = new AbortController()
        controller.abort()
        let embeds = 0
        const result = await indexAlbumAssets({
            database: db,
            dataDir: root,
            albumId,
            limit: 10,
            embedder: fakeEmbedder(() => {
                embeds += 1
            }),
            device: 'dml',
            signal: controller.signal,
        })
        expect(result).toMatchObject({ indexed: 0, stopped: true, device: 'dml' })
        expect(embeds).toBe(0)
        expect(countVectors(db)).toBe(0)
    })
})
it('分批索引只处理缺向量的资产，不会反复重算同一批', async () => {
    const root = setup(60)
    const db = database as AppDatabase
    let embeds = 0
    const embedder = fakeEmbedder(() => {
        embeds += 1
    })

    const first = await indexAlbumAssets({
        database: db,
        dataDir: root,
        albumId,
        limit: 50,
        onlyMissingVectors: true,
        embedder,
        device: 'dml',
    })
    expect(first.indexed).toBe(50)
    expect(countVectors(db)).toBe(50)

    const second = await indexAlbumAssets({
        database: db,
        dataDir: root,
        albumId,
        limit: 50,
        onlyMissingVectors: true,
        embedder,
        device: 'dml',
    })
    expect(second.indexed).toBe(10)
    expect(countVectors(db)).toBe(60)

    const third = await indexAlbumAssets({
        database: db,
        dataDir: root,
        albumId,
        limit: 50,
        onlyMissingVectors: true,
        embedder,
        device: 'dml',
    })
    expect(third.indexed).toBe(0)
    // 60 张资产各前向一次，重复批次会明显超过这个数字。
    expect(embeds).toBe(60)
})
