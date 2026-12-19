import type { AppDatabase } from '../data/database'
import type { AlbumVectorIndex } from './index'
import { getAlbumVectorIndex, searchVectorIndex } from './index'

/** 相似资产命中。 */
export interface SimilarAssetHit {
    /** 资产序号 */
    readonly seq: number
    /** 余弦相似度，保留四位小数 */
    readonly score: number
}

/** 默认返回条数。 */
const DEFAULT_LIMIT = 12

/** 允许的最大返回条数，与路由契约一致。 */
const MAX_LIMIT = 60

/** 允许的最小返回条数。 */
const MIN_LIMIT = 1

/**
 * 把调用方传入的条数收敛到契约区间。
 *
 * @param limit 期望条数，省略时使用默认值
 * @returns 位于 1..60 的整数条数
 */
function resolveLimit(limit?: number): number {
    if (limit === undefined || !Number.isFinite(limit)) {
        return DEFAULT_LIMIT
    }
    const rounded = Math.trunc(limit)
    return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, rounded))
}

/**
 * 在索引的序号列中定位指定资产的行号。
 *
 * 序号列按升序排列，二分查找替代线性扫描。
 *
 * @param index 相册向量索引
 * @param seq 资产序号
 * @returns 行号，未收录时返回 -1
 */
function rowOfSeq(index: AlbumVectorIndex, seq: number): number {
    let low = 0
    let high = index.seqs.length - 1
    while (low <= high) {
        const mid = (low + high) >>> 1
        const value = index.seqs[mid]!
        if (value === seq) {
            return mid
        }
        if (value < seq) {
            low = mid + 1
        } else {
            high = mid - 1
        }
    }
    return -1
}

/**
 * 取出索引矩阵的一行并还原为 0..255 的无符号查询向量。
 *
 * 矩阵按 int8 有符号存储，负值加 256 即为原始量化字节。
 *
 * @param index 相册向量索引
 * @param row 行号
 * @returns 量化查询向量
 */
function readQueryBytes(index: AlbumVectorIndex, row: number): Uint8Array {
    const { matrix, dim } = index
    const query = new Uint8Array(dim)
    const offset = row * dim
    for (let axis = 0; axis < dim; axis += 1) {
        const value = matrix[offset + axis]!
        query[axis] = value < 0 ? value + 256 : value
    }
    return query
}

/**
 * 以某个资产的向量为查询，在相册内检索相似资产。
 *
 * 结果不含查询资产自身，按余弦相似度降序排列；资产没有向量（或相册尚无向量）时返回空数组。
 *
 * @param database 应用数据库
 * @param input 检索参数：相册 ID、查询资产序号、返回条数（默认 12，收敛到 1..60）
 * @returns 相似资产命中列表，分数保留四位小数
 */
export function findSimilarAssets(
    database: AppDatabase,
    input: { readonly albumId: string; readonly seq: number; readonly limit?: number },
): SimilarAssetHit[] {
    const index = getAlbumVectorIndex(database, input.albumId)
    if (index.seqs.length === 0) {
        return []
    }
    const row = rowOfSeq(index, input.seq)
    if (row < 0) {
        return []
    }
    const limit = resolveLimit(input.limit)
    const query = readQueryBytes(index, row)
    // 多取一条以抵消被排除的查询资产自身。
    const candidates = searchVectorIndex(index, query, limit + 1)
    const hits: SimilarAssetHit[] = []
    for (const candidate of candidates) {
        if (candidate.seq === input.seq) {
            continue
        }
        hits.push({ seq: candidate.seq, score: Number(candidate.score.toFixed(4)) })
        if (hits.length >= limit) {
            break
        }
    }
    return hits
}

/**
 * 相似检索空结果的原因。
 *
 * - `ok`：相册与查询资产都有向量，检索正常（结果可能为空）
 * - `no-index`：相册还没有任何向量索引
 * - `not-indexed`：相册有索引，但查询资产本身没有向量
 */
export type SimilarReason = 'ok' | 'no-index' | 'not-indexed'

/**
 * 判定相似检索的真实状态，供渲染层区分三种空结果。
 *
 * 与 {@link findSimilarAssets} 使用同一份进程内索引缓存，不额外查询数据库。
 *
 * @param database 应用数据库
 * @param input 检索参数：相册 ID 与查询资产序号
 * @returns 空结果原因
 */
export function resolveSimilarReason(
    database: AppDatabase,
    input: { readonly albumId: string; readonly seq: number },
): SimilarReason {
    const index = getAlbumVectorIndex(database, input.albumId)
    if (index.seqs.length === 0) {
        return 'no-index'
    }
    return rowOfSeq(index, input.seq) < 0 ? 'not-indexed' : 'ok'
}
