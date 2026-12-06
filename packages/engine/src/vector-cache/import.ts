import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AppDatabase } from '@picturex/core/db'
import {
    decodeVectorChunk,
    isVectorChunkFile,
    VECTOR_CACHE_DIR,
    VECTOR_CACHE_MANIFEST,
    type VectorCacheManifest,
    type VectorChunkEntry,
} from './format'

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
    /** 相册根目录 */
    readonly albumRootPath: string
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
    /** 因校验失败跳过的块数 */
    readonly skipped: number
    /** 缺失的块数 */
    readonly missing: number
}

/** 相册根向量缓存概况。 */
export interface VectorCacheStatus {
    /** 可读取的块数 */
    readonly blocks: number
    /** 可读取块的总字节数 */
    readonly bytes: number
    /** 导出时间，毫秒时间戳 */
    readonly exportedAt: number
}

/**
 * 判断值是否为普通对象。
 *
 * @param value 待判断值
 * @returns 是普通对象返回 true
 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验并还原清单，字段不合法时返回 null。
 *
 * @param value 原始 JSON 值
 * @returns 清单；不合法返回 null
 */
function parseManifest(value: unknown): VectorCacheManifest | null {
    if (!isRecord(value) || value.version !== 1) {
        return null
    }
    const { modelId, dim, quant, preprocess, labelSetVersion, chunkSize, updatedAt, blocks } = value
    if (typeof modelId !== 'string' || modelId.length === 0) {
        return null
    }
    if (typeof dim !== 'number' || !Number.isInteger(dim) || dim <= 0) {
        return null
    }
    if (typeof quant !== 'string' || quant.length === 0) {
        return null
    }
    if (typeof preprocess !== 'string') {
        return null
    }
    if (typeof labelSetVersion !== 'number' || !Number.isInteger(labelSetVersion)) {
        return null
    }
    if (typeof chunkSize !== 'number' || !Number.isInteger(chunkSize) || chunkSize <= 0) {
        return null
    }
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
        return null
    }
    if (!Array.isArray(blocks)) {
        return null
    }

    const parsed: VectorCacheManifest['blocks'] = []
    for (const item of blocks) {
        if (!isRecord(item)) {
            return null
        }
        const { file, sha256, firstSeq, count } = item
        if (typeof file !== 'string' || !isVectorChunkFile(file)) {
            return null
        }
        if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
            return null
        }
        if (typeof firstSeq !== 'number' || !Number.isInteger(firstSeq) || firstSeq < 0) {
            return null
        }
        if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) {
            return null
        }
        parsed.push({ file, sha256, firstSeq, count })
    }

    return {
        version: 1,
        modelId,
        dim,
        quant,
        preprocess,
        labelSetVersion,
        chunkSize,
        updatedAt,
        blocks: parsed,
    }
}

/**
 * 读取相册根中的向量缓存清单。
 *
 * @param albumRootPath 相册根目录
 * @returns 清单；缺失、JSON 损坏或字段非法返回 null
 */
export function readVectorCacheManifest(albumRootPath: string): VectorCacheManifest | null {
    const path = join(albumRootPath, VECTOR_CACHE_DIR, VECTOR_CACHE_MANIFEST)
    if (!existsSync(path)) {
        return null
    }
    let raw: unknown
    try {
        raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
        return null
    }
    return parseManifest(raw)
}

/**
 * 从相册根导入向量缓存到本地数据库。
 *
 * 模型标识、维度或量化方式不一致时直接放弃导入；块 SHA-256 校验失败计为跳过，
 * 块文件缺失计为缺失。写入按每 500 行一个事务批量执行。
 *
 * @param options 导入参数
 * @returns 导入条数、跳过块数与缺失块数
 */
export async function importVectorCache(
    options: ImportVectorCacheOptions,
): Promise<VectorCacheImportResult> {
    const { database, albumRootPath, albumId, expected } = options
    const manifest = readVectorCacheManifest(albumRootPath)
    if (!manifest) {
        return { imported: 0, skipped: 0, missing: 0 }
    }
    if (
        manifest.modelId !== expected.modelId ||
        manifest.dim !== expected.dim ||
        manifest.quant !== expected.quant
    ) {
        return { imported: 0, skipped: 0, missing: 0 }
    }
    if (expected.preprocess !== undefined && manifest.preprocess !== expected.preprocess) {
        return { imported: 0, skipped: 0, missing: 0 }
    }
    if (
        expected.labelSetVersion !== undefined &&
        manifest.labelSetVersion !== expected.labelSetVersion
    ) {
        return { imported: 0, skipped: 0, missing: 0 }
    }

    const directory = join(albumRootPath, VECTOR_CACHE_DIR)
    const now = options.now ?? Date.now()
    const insert = database.prepare(
        `INSERT OR REPLACE INTO asset_vectors
            (album_id, asset_seq, model_id, dim, quant, vec, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )

    let imported = 0
    let skipped = 0
    let missing = 0
    let batch: VectorChunkEntry[] = []
    const flush = (): void => {
        if (batch.length === 0) {
            return
        }
        const rows = batch
        batch = []
        database.transaction(() => {
            for (const entry of rows) {
                insert.run(
                    albumId,
                    entry.seq,
                    manifest.modelId,
                    manifest.dim,
                    manifest.quant,
                    Buffer.from(entry.vec),
                    now,
                )
            }
        })
        imported += rows.length
    }

    for (const block of manifest.blocks) {
        const path = join(directory, block.file)
        if (!existsSync(path)) {
            missing += 1
            continue
        }
        let data: Buffer
        try {
            data = readFileSync(path)
        } catch {
            missing += 1
            continue
        }
        const sha256 = createHash('sha256').update(data).digest('hex')
        if (sha256 !== block.sha256) {
            skipped += 1
            continue
        }
        let chunk: ReturnType<typeof decodeVectorChunk>
        try {
            chunk = decodeVectorChunk(data)
        } catch {
            skipped += 1
            continue
        }
        if (
            chunk.dim !== manifest.dim ||
            chunk.quant !== manifest.quant ||
            chunk.entries.length !== block.count ||
            chunk.entries[0]?.seq !== block.firstSeq
        ) {
            skipped += 1
            continue
        }
        for (const entry of chunk.entries) {
            batch.push(entry)
            if (batch.length >= IMPORT_BATCH_SIZE) {
                flush()
            }
        }
    }
    flush()

    return { imported, skipped, missing }
}

/**
 * 读取相册根向量缓存概况。
 *
 * 只统计清单中仍可读取的块文件；清单缺失或损坏返回 null。
 *
 * @param albumRootPath 相册根目录
 * @returns 块数、字节数与导出时间
 */
export function vectorCacheStatus(albumRootPath: string): VectorCacheStatus | null {
    const manifest = readVectorCacheManifest(albumRootPath)
    if (!manifest) {
        return null
    }
    const directory = join(albumRootPath, VECTOR_CACHE_DIR)
    let blocks = 0
    let bytes = 0
    for (const block of manifest.blocks) {
        try {
            const stat = statSync(join(directory, block.file))
            if (!stat.isFile()) {
                continue
            }
            blocks += 1
            bytes += stat.size
        } catch {
            // 缺失块不计入概况，由导入流程单独计数。
        }
    }
    return { blocks, bytes, exportedAt: manifest.updatedAt }
}
