import { existsSync } from 'node:fs'
import type { AppDatabase } from '@picturex/core/db'
import { albumVectorsDatabasePath, openAlbumVectorsDatabase } from '@picturex/core/album'
import { readVectorMeta } from './export'
import type { VectorCacheMeta } from './format'

/** 每批写入数据库的行数。 */
const IMPORT_BATCH_SIZE = 500

/** 导入时期望的向量标识。 */
interface VectorCacheExpected {
    /** 向量模型标识 */
    readonly modelId: string
    /** 向量维度 */
    readonly dim: number
    /** 量化方式 */
    readonly quant: string
    /** 预处理描述；省略时不校验 */
    readonly preprocess?: string
    /** 标签集合版本；省略时不校验 */
    readonly labelSetVersion?: number
}

/** 导入向量缓存参数。 */
export interface ImportVectorCacheOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册数据目录（普通相册为 `.px`，关联相册为本地 link 目录） */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 期望的向量标识 */
    readonly expected: VectorCacheExpected
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 向量缓存导入结果。 */
export interface VectorCacheImportResult {
    /** 成功写入的向量条数 */
    readonly imported: number
}

/** 相册向量缓存概况。 */
export interface VectorCacheStatus {
    /** 可读取的向量条数 */
    readonly vectors: number
    /** 向量总字节数 */
    readonly bytes: number
    /** 导出时间，毫秒时间戳 */
    readonly exportedAt: number
}

/**
 * 读取相册向量库的元信息。
 *
 * @param dataDir 相册数据目录
 * @returns 元信息；库不存在或字段不完整时为 null
 */
export function readVectorCacheMeta(dataDir: string): VectorCacheMeta | null {
    if (!existsSync(albumVectorsDatabasePath(dataDir))) {
        return null
    }
    return readVectorMeta(openAlbumVectorsDatabase(dataDir))
}

/**
 * 从相册向量库导入向量到本地 `app.db`。
 *
 * 模型标识、维度或量化方式不一致时直接放弃导入；写入按每 500 行一个事务批量执行。
 *
 * @param options 导入参数
 * @returns 导入条数
 */
export async function importVectorCache(
    options: ImportVectorCacheOptions,
): Promise<VectorCacheImportResult> {
    const { database, dataDir, albumId, expected } = options
    const meta = readVectorCacheMeta(dataDir)
    if (!meta) {
        return { imported: 0 }
    }
    if (
        meta.modelId !== expected.modelId ||
        meta.dim !== expected.dim ||
        meta.quant !== expected.quant
    ) {
        return { imported: 0 }
    }
    if (expected.preprocess !== undefined && meta.preprocess !== expected.preprocess) {
        return { imported: 0 }
    }
    if (
        expected.labelSetVersion !== undefined &&
        meta.labelSetVersion !== expected.labelSetVersion
    ) {
        return { imported: 0 }
    }

    const db = openAlbumVectorsDatabase(dataDir)
    const rows = db
        .prepare(
            'SELECT seq, vec FROM vectors WHERE model_id = ? AND dim = ? AND quant = ? ORDER BY seq ASC',
        )
        .all(meta.modelId, meta.dim, meta.quant) as unknown as {
        seq: number
        vec: Uint8Array
    }[]
    if (rows.length === 0) {
        return { imported: 0 }
    }

    const now = options.now ?? Date.now()
    const insert = database.prepare(
        `INSERT OR REPLACE INTO asset_vectors
            (album_id, asset_seq, model_id, dim, quant, vec, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    let imported = 0
    for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
        const chunk = rows.slice(start, start + IMPORT_BATCH_SIZE)
        database.transaction(() => {
            for (const row of chunk) {
                insert.run(
                    albumId,
                    row.seq,
                    meta.modelId,
                    meta.dim,
                    meta.quant,
                    Buffer.from(row.vec),
                    now,
                )
            }
        })
        imported += chunk.length
    }

    return { imported }
}

/**
 * 读取相册向量缓存概况。
 *
 * @param dataDir 相册数据目录
 * @returns 向量条数、字节数与导出时间；库不存在或元信息不完整时为 null
 */
export function vectorCacheStatus(dataDir: string): VectorCacheStatus | null {
    const meta = readVectorCacheMeta(dataDir)
    if (!meta) {
        return null
    }
    const db = openAlbumVectorsDatabase(dataDir)
    const stats = db
        .prepare('SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(vec)), 0) AS bytes FROM vectors')
        .get() as { count: number; bytes: number }
    return { vectors: stats.count, bytes: stats.bytes, exportedAt: meta.updatedAt }
}
