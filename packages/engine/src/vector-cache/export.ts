import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppDatabase } from '@picturex/core/db'
import {
    DEFAULT_CHUNK_SIZE,
    encodeVectorChunk,
    VECTOR_CACHE_DIR,
    VECTOR_CACHE_MANIFEST,
    type VectorCacheManifest,
    type VectorChunkEntry,
} from './format'
import { readVectorCacheManifest } from './import'

/** 向量缓存导出结果。 */
export interface VectorCacheExportResult {
    /** 导出的块数 */
    readonly blocks: number
    /** 块文件总字节数 */
    readonly bytes: number
    /** 导出时间，毫秒时间戳 */
    readonly exportedAt: number
}

/** 导出向量缓存参数。 */
export interface ExportVectorCacheOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册根目录 */
    readonly albumRootPath: string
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
    /** 每块条数，默认 4096 */
    readonly chunkSize?: number
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 数据库中的向量行。 */
interface VectorRow {
    readonly seq: number
    readonly dim: number
    readonly quant: string
    readonly vec: Uint8Array
}

/**
 * 把相册向量导出到相册根的 `metadata/vectors`。
 *
 * 只导出未删除资产的向量；块文件按内容寻址，已存在同内容文件时跳过写入。
 * 清单与块都先写临时文件再重命名，成功后清理旧清单中不再引用的块。
 *
 * @param options 导出参数
 * @returns 块数、总字节数与导出时间
 * @throws {RangeError} 量化方式、维度或每块条数非法时抛出
 */
export async function exportVectorCache(
    options: ExportVectorCacheOptions,
): Promise<VectorCacheExportResult> {
    const { database, albumRootPath, albumId, modelId, dim, quant } = options
    const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE
    if (!Number.isInteger(chunkSize) || chunkSize < 1) {
        throw new RangeError('每块条数必须是正整数')
    }

    const rows = database
        .prepare(
            `SELECT v.asset_seq AS seq, v.dim AS dim, v.quant AS quant, v.vec AS vec
             FROM asset_vectors AS v
             JOIN assets AS a ON a.album_id = v.album_id AND a.seq = v.asset_seq
             WHERE v.album_id = ? AND v.model_id = ? AND v.dim = ? AND v.quant = ?
                   AND a.deleted_at IS NULL
             ORDER BY v.asset_seq ASC`,
        )
        .all(albumId, modelId, dim, quant) as unknown as VectorRow[]

    const directory = join(albumRootPath, VECTOR_CACHE_DIR)
    const previous = readVectorCacheManifest(albumRootPath)
    mkdirSync(directory, { recursive: true })

    const blocks: VectorCacheManifest['blocks'] = []
    let bytes = 0
    for (let start = 0; start < rows.length; start += chunkSize) {
        const slice = rows.slice(start, start + chunkSize)
        const entries: VectorChunkEntry[] = slice.map((row) => ({ seq: row.seq, vec: row.vec }))
        const first = entries[0]
        if (!first) {
            continue
        }
        const data = encodeVectorChunk({ quant, dim, entries })
        const sha256 = createHash('sha256').update(data).digest('hex')
        const file = `chunk-${sha256.slice(0, 16)}.bin`
        const target = join(directory, file)
        if (!existsSync(target)) {
            const temporary = `${target}.tmp`
            writeFileSync(temporary, data)
            renameSync(temporary, target)
        }
        blocks.push({ file, sha256, firstSeq: first.seq, count: entries.length })
        bytes += data.length
    }

    const exportedAt = options.now ?? Date.now()
    const manifest: VectorCacheManifest = {
        version: 1,
        modelId,
        dim,
        quant,
        preprocess: options.preprocess ?? '',
        labelSetVersion: options.labelSetVersion ?? 0,
        chunkSize,
        updatedAt: exportedAt,
        blocks,
    }
    const manifestPath = join(directory, VECTOR_CACHE_MANIFEST)
    const temporaryManifest = `${manifestPath}.tmp`
    writeFileSync(temporaryManifest, `${JSON.stringify(manifest, null, 4)}\n`)
    renameSync(temporaryManifest, manifestPath)

    if (previous) {
        const keep = new Set(blocks.map((block) => block.file))
        for (const block of previous.blocks) {
            if (keep.has(block.file)) {
                continue
            }
            const path = join(directory, block.file)
            if (existsSync(path)) {
                unlinkSync(path)
            }
        }
    }

    return { blocks: blocks.length, bytes, exportedAt }
}
