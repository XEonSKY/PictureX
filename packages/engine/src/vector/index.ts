import type { AppDatabase } from '@picturex/core/db'
import {
    EMBEDDING_DIM,
    EMBEDDING_MODEL_ID,
    EMBEDDING_QUANT,
    getClipEmbedder,
    modelDirOf,
} from '../ai/embedding'
import { composeEnglishQuery, getQueryTranslator, needsTranslation } from '../ai/translate'

/** 相册向量索引：序号与稠密矩阵一一对应。 */
export interface AlbumVectorIndex {
    /** 资产序号，升序 */
    readonly seqs: Int32Array
    /** 量化为 int8 的单位向量矩阵 */
    readonly matrix: Int8Array
    /** 向量维度 */
    readonly dim: number
}

/** 语义检索命中。 */
export interface SemanticHit {
    /** 资产序号 */
    readonly seq: number
    /** 综合相关性分数 */
    readonly score: number
}

/** 量化放大倍数。 */
const QUANT_SCALE = 127

/** 索引缓存条目。 */
interface CacheEntry {
    readonly index: AlbumVectorIndex
    readonly stamp: string
}

const indexCache = new Map<string, CacheEntry>()

/**
 * 把归一化向量量化到 int8。
 *
 * @param vector 单位向量
 * @returns 量化字节
 */
export function quantizeVector(vector: Float32Array): Uint8Array {
    const bytes = new Uint8Array(vector.length)
    for (let index = 0; index < vector.length; index += 1) {
        const value = Math.round(vector[index]! * QUANT_SCALE)
        bytes[index] = Math.max(-127, Math.min(127, value)) & 0xff
    }
    return bytes
}

/**
 * 把 int8 字节还原为浮点向量。
 *
 * @param bytes 量化字节
 * @returns 浮点向量
 */
export function dequantizeVector(bytes: Uint8Array): Float32Array {
    const vector = new Float32Array(bytes.length)
    for (let index = 0; index < bytes.length; index += 1) {
        const value = bytes[index]! > 127 ? bytes[index]! - 256 : bytes[index]!
        vector[index] = value / QUANT_SCALE
    }
    return vector
}

/**
 * 写入或更新单个资产的向量。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param bytes 量化向量
 * @param now 当前时间
 * @returns 无
 */
export function writeAssetVector(
    database: AppDatabase,
    albumId: string,
    seq: number,
    bytes: Uint8Array,
    now: number = Date.now(),
): void {
    database
        .prepare(
            `INSERT OR REPLACE INTO asset_vectors
                 (album_id, asset_seq, model_id, dim, quant, vec, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(albumId, seq, EMBEDDING_MODEL_ID, bytes.length, EMBEDDING_QUANT, bytes, now)
}

/**
 * 读取相册全部有效向量并按序号升序装配为稠密矩阵。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param modelId 向量模型标识，默认当前模型
 * @returns 相册向量索引
 */
function readAlbumVectorIndex(
    database: AppDatabase,
    albumId: string,
    modelId: string = EMBEDDING_MODEL_ID,
): AlbumVectorIndex {
    const rows = database
        .prepare(
            `SELECT v.asset_seq AS seq, v.vec AS vec
             FROM asset_vectors v
             JOIN assets a ON a.album_id = v.album_id AND a.seq = v.asset_seq
             WHERE v.album_id = ? AND v.model_id = ? AND a.deleted_at IS NULL
             ORDER BY v.asset_seq ASC`,
        )
        .all(albumId, modelId) as unknown as { seq: number; vec: Uint8Array }[]
    const dim = EMBEDDING_DIM
    const seqs = new Int32Array(rows.length)
    const matrix = new Int8Array(rows.length * dim)
    for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]!
        seqs[index] = row.seq
        const bytes = row.vec
        if (bytes.length !== dim) {
            continue
        }
        const offset = index * dim
        for (let axis = 0; axis < dim; axis += 1) {
            const value = bytes[axis]!
            matrix[offset + axis] = value > 127 ? value - 256 : value
        }
    }
    return { seqs, matrix, dim }
}

/**
 * 计算索引指纹，用于判定缓存是否失效。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param modelId 向量模型标识
 * @returns 指纹字符串
 */
function indexStamp(database: AppDatabase, albumId: string, modelId: string): string {
    const row = database
        .prepare(
            `SELECT COUNT(*) AS count, COALESCE(MAX(updated_at), 0) AS updated
             FROM asset_vectors WHERE album_id = ? AND model_id = ?`,
        )
        .get(albumId, modelId) as unknown as { count: number; updated: number }
    return `${String(row.count)}:${String(row.updated)}`
}

/**
 * 读取带进程内缓存的相册向量索引；写入后调用 {@link invalidateAlbumVectorIndex}。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param modelId 向量模型标识
 * @returns 相册向量索引
 */
export function getAlbumVectorIndex(
    database: AppDatabase,
    albumId: string,
    modelId: string = EMBEDDING_MODEL_ID,
): AlbumVectorIndex {
    const key = `${albumId}::${modelId}`
    const stamp = indexStamp(database, albumId, modelId)
    const cached = indexCache.get(key)
    if (cached && cached.stamp === stamp) {
        return cached.index
    }
    const index = readAlbumVectorIndex(database, albumId, modelId)
    indexCache.set(key, { index, stamp })
    return index
}

/**
 * 使相册向量索引缓存失效。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
export function invalidateAlbumVectorIndex(albumId?: string): void {
    if (!albumId) {
        indexCache.clear()
        return
    }
    for (const key of [...indexCache.keys()]) {
        if (key.startsWith(`${albumId}::`)) {
            indexCache.delete(key)
        }
    }
}

/**
 * 在索引上做全量 int8 点积扫描，返回前 k 个命中。
 *
 * @param index 相册向量索引
 * @param query 量化后的查询向量
 * @param k 返回数量
 * @returns 命中列表，按分数降序
 */
export function searchVectorIndex(
    index: AlbumVectorIndex,
    query: Uint8Array,
    k: number,
): SemanticHit[] {
    const { matrix, seqs, dim } = index
    if (dim !== EMBEDDING_DIM || query.length !== dim || seqs.length === 0) {
        return []
    }
    const normalized = new Int8Array(dim)
    for (let axis = 0; axis < dim; axis += 1) {
        const value = query[axis]!
        normalized[axis] = value > 127 ? value - 256 : value
    }
    const norm = (QUANT_SCALE * QUANT_SCALE) as number
    const hits: SemanticHit[] = []
    for (let row = 0; row < seqs.length; row += 1) {
        const offset = row * dim
        let dot = 0
        for (let axis = 0; axis < dim; axis += 1) {
            dot += matrix[offset + axis]! * normalized[axis]!
        }
        hits.push({ seq: seqs[row]!, score: dot / norm })
    }
    hits.sort((left, right) => right.score - left.score)
    return hits.slice(0, k)
}

/**
 * 统计相册向量覆盖率。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param modelId 向量模型标识
 * @returns 已收录、总数与过期数量
 */
export function countVectorStatus(
    database: AppDatabase,
    albumId: string,
    modelId: string = EMBEDDING_MODEL_ID,
): { indexed: number; total: number; stale: number } {
    const total = (
        database
            .prepare(
                'SELECT COUNT(*) AS count FROM assets WHERE album_id = ? AND deleted_at IS NULL',
            )
            .get(albumId) as unknown as { count: number }
    ).count
    const indexed = (
        database
            .prepare(
                `SELECT COUNT(*) AS count FROM asset_vectors v
                 JOIN assets a ON a.album_id = v.album_id AND a.seq = v.asset_seq
                 WHERE v.album_id = ? AND v.model_id = ? AND a.deleted_at IS NULL`,
            )
            .get(albumId, modelId) as unknown as { count: number }
    ).count
    const stale = (
        database
            .prepare(
                'SELECT COUNT(*) AS count FROM asset_vectors WHERE album_id = ? AND model_id <> ?',
            )
            .get(albumId, modelId) as unknown as { count: number }
    ).count
    return { indexed, total, stale }
}

/**
 * 按语义检索相册资产，并对候选做标签/文件名加权重排。
 *
 * @param input 检索参数
 * @returns 按相关性降序的命中列表
 * @throws {AppError} 未安装模型或相册不存在时抛出
 */
export async function searchAlbumSemantics(input: {
    readonly database: AppDatabase
    readonly dataDir: string
    readonly albumId: string
    readonly query: string
    readonly limit: number
    readonly device?: string
    /** 是否把非英文查询翻译为英文，省略时读取设置 */
    readonly translate?: boolean
    /** 注入嵌入器，用于测试 */
    readonly embedder?: import('../ai/embedding').ClipEmbedder
}): Promise<{
    hits: SemanticHit[]
    scores: Record<string, number>
    translatedQuery?: string
}> {
    const rawQuery = input.query.trim()
    if (rawQuery.length === 0) {
        return { hits: [], scores: {} }
    }
    let device = input.device ?? 'cpu'
    let translateEnabled = input.translate === true
    /** 固定优先通用小模型：专用机器翻译后端已从设置中移除。 */
    const preferLlm = true
    let preferredTier = 'qwen3-0.6b'
    if (!input.embedder) {
        // 沿用推理引擎设置解析设备，向量化与打标共用同一加速设备。
        const settings = (await import('@picturex/core/settings')).loadSettings(input.dataDir)
        if (input.translate === undefined) {
            translateEnabled = settings.queryTranslation
        }
        preferredTier = settings.queryTranslationModel
        const probe = await (await import('../ai/device')).probeInference()
        const target = (await import('../ai/device')).resolveInferenceTarget(
            probe,
            settings.inferenceEngine,
            settings.inferenceDevice,
        )
        device =
            input.device ??
            (await import('../ai/device')).toRuntimeDevice(target.engine, target.device).device
    }
    let query = rawQuery
    let translatedQuery: string | undefined
    if (translateEnabled && needsTranslation(rawQuery)) {
        // 翻译失败不阻塞检索：退回原始查询。
        try {
            const translator = await getQueryTranslator(
                input.dataDir,
                device,
                preferLlm,
                preferredTier,
            )
            // 通用小模型能直接处理构图与圈层词，术语表只用于专用 MT 后端。
            const translated =
                translator.kind === 'llm'
                    ? await translator.translate(rawQuery)
                    : await composeEnglishQuery(rawQuery, (segment) =>
                          translator.translate(segment),
                      )
            if (translated.length > 0 && !needsTranslation(translated)) {
                query = translated
                translatedQuery = translated
            }
        } catch {
            // 翻译模型不可用时仍可用术语表兜底。
            const glossary = await composeEnglishQuery(rawQuery, () => Promise.resolve(''))
            if (glossary.length > 0 && !needsTranslation(glossary)) {
                query = glossary
                translatedQuery = glossary
            }
        }
    }
    const embedder =
        input.embedder ??
        (await getClipEmbedder(input.dataDir, modelDirOf(input.dataDir, 'clip-zero-shot'), device))
    const vector = await embedder.embedText(query)
    const query_bytes = quantizeVector(vector)
    const index = getAlbumVectorIndex(input.database, input.albumId)
    if (index.seqs.length === 0) {
        return { hits: [], scores: {}, ...(translatedQuery ? { translatedQuery } : {}) }
    }
    const candidates = searchVectorIndex(index, query_bytes, Math.max(input.limit * 4, 120))
    const tokens = query
        .toLowerCase()
        .split(/[^a-z0-9\u4e00-\u9fff]+/u)
        .filter((token) => token.length >= 2)
    const boost = new Map<number, number>()
    for (const hit of candidates) {
        const row = input.database
            .prepare(
                `SELECT filename AS filename,
                        (SELECT GROUP_CONCAT(t.name_key, ' ') FROM asset_tags at
                             JOIN tags t ON t.album_id = at.album_id AND t.id = at.tag_id
                         WHERE at.album_id = ? AND at.asset_seq = ?) AS tagKeys
                 FROM assets WHERE album_id = ? AND seq = ?`,
            )
            .get(input.albumId, hit.seq, input.albumId, hit.seq) as unknown as
            { filename: string; tagKeys: string | null } | undefined
        const haystack = `${row?.filename ?? ''} ${row?.tagKeys ?? ''}`.toLowerCase()
        let textBoost = 0
        for (const token of tokens) {
            if (haystack.includes(token)) {
                textBoost = 1
                break
            }
        }
        boost.set(hit.seq, textBoost)
    }
    const ranked = candidates
        .map((hit) => ({
            seq: hit.seq,
            score: hit.score * 0.85 + (boost.get(hit.seq) ?? 0) * 0.15,
        }))
        .sort((left, right) => right.score - left.score)
        .slice(0, input.limit)
    const scores: Record<string, number> = {}
    for (const hit of ranked) {
        scores[String(hit.seq)] = hit.score
    }
    return { hits: ranked, scores, ...(translatedQuery ? { translatedQuery } : {}) }
}
