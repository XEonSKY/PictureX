import type { DatabaseSync } from 'node:sqlite'
import type { AppDatabase } from '@picturex/core/db'
import { openAlbumVectorsDatabase } from '@picturex/core/album'
import { parseVectorMeta, vectorMetaPairs, type VectorCacheMeta } from './format'

/** 向量缓存导出结果。 */
export interface VectorCacheExportResult {
    /** 导出的向量条数 */
    readonly vectors: number
    /** 向量字节总数 */
    readonly bytes: number
    /** 导出时间，毫秒时间戳 */
    readonly exportedAt: number
}

/** 导出向量缓存参数。 */
export interface ExportVectorCacheOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册数据目录（普通相册为 `.px`，关联相册为本地 link 目录） */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 向量模型标识 */
    readonly modelId: string
    /** 向量维度 */
    readonly dim: number
    /** 量化方式，支持 int8 与 f32 */
    readonly quant: string
    /** 预处理描述，默认空字符串 */
    readonly preprocess?: string
    /** 标签集合版本，默认 0 */
    readonly labelSetVersion?: number
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 数据库中的向量行。 */
interface VectorRow {
    readonly seq: number
    readonly vec: Uint8Array
}

/**
 * 读取相册向量库的元信息。
 *
 * @param db 向量库连接
 * @returns 元信息；库为空或字段不完整时为 null
 */
export function readVectorMeta(db: DatabaseSync): VectorCacheMeta | null {
    const rows = db.prepare('SELECT key, value FROM vector_meta').all() as unknown as {
        key: string
        value: string
    }[]
    return parseVectorMeta(new Map(rows.map((row) => [row.key, row.value])))
}

/**
 * 把相册向量导出到相册数据目录的 `vectors.db`。
 *
 * 只导出未删除资产、且与本次模型标识一致的向量；整库覆盖写入，一个事务完成，
 * 不走跨库事务：向量是可从原图重建的派生数据，失败只影响缓存可用性。
 *
 * @param options 导出参数
 * @returns 向量条数、总字节数与导出时间
 * @throws {RangeError} 维度或模型标识非法时抛出
 */
export async function exportVectorCache(
    options: ExportVectorCacheOptions,
): Promise<VectorCacheExportResult> {
    const { database, dataDir, albumId, modelId, dim, quant } = options
    if (!Number.isInteger(dim) || dim <= 0) {
        throw new RangeError('向量维度必须是正整数')
    }
    if (modelId.length === 0) {
        throw new RangeError('向量模型标识不能为空')
    }

    const rows = database
        .prepare(
            `SELECT v.asset_seq AS seq, v.vec AS vec
             FROM asset_vectors AS v
             JOIN assets AS a ON a.album_id = v.album_id AND a.seq = v.asset_seq
             WHERE v.album_id = ? AND v.model_id = ? AND v.dim = ? AND v.quant = ?
                   AND a.deleted_at IS NULL
             ORDER BY v.asset_seq ASC`,
        )
        .all(albumId, modelId, dim, quant) as unknown as VectorRow[]

    const exportedAt = options.now ?? Date.now()
    const db = openAlbumVectorsDatabase(dataDir)
    let bytes = 0
    db.exec('BEGIN IMMEDIATE')
    try {
        db.exec('DELETE FROM vectors')
        const insert = db.prepare(
            'INSERT OR REPLACE INTO vectors (seq, model_id, dim, quant, vec, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        for (const row of rows) {
            const vec = Buffer.from(row.vec)
            bytes += vec.length
            insert.run(row.seq, modelId, dim, quant, vec, exportedAt)
        }
        const meta: VectorCacheMeta = {
            modelId,
            dim,
            quant,
            preprocess: options.preprocess ?? '',
            labelSetVersion: options.labelSetVersion ?? 0,
            updatedAt: exportedAt,
            count: rows.length,
        }
        const putMeta = db.prepare('INSERT OR REPLACE INTO vector_meta (key, value) VALUES (?, ?)')
        db.exec('DELETE FROM vector_meta')
        for (const [key, value] of vectorMetaPairs(meta)) {
            putMeta.run(key, value)
        }
        db.exec('COMMIT')
    } catch (error) {
        db.exec('ROLLBACK')
        throw error
    }

    return { vectors: rows.length, bytes, exportedAt }
}
