/**
 * 向量缓存库的共用定义。
 *
 * 向量不再导出为相册根下的 `metadata/vectors` 目录与块文件，而是写入相册数据目录的
 * `vectors.db`：一条资产一行向量，元信息放 `vector_meta`。这样相册根只剩用户媒体与
 * `.px`，拷贝相册时向量随库一起走，也避免了块文件的寻址与校验开销。
 */

/** 向量缓存元信息。 */
export interface VectorCacheMeta {
    /** 向量模型标识 */
    readonly modelId: string
    /** 向量维度 */
    readonly dim: number
    /** 量化方式 */
    readonly quant: string
    /** 预处理描述 */
    readonly preprocess: string
    /** 标签集合版本 */
    readonly labelSetVersion: number
    /** 导出时间，毫秒时间戳 */
    readonly updatedAt: number
    /** 向量条数 */
    readonly count: number
}

/**
 * 把向量缓存的元信息字段收敛为字符串表，便于整体写入 `vector_meta`。
 *
 * @param meta 元信息
 * @returns 键值对
 */
export function vectorMetaPairs(meta: VectorCacheMeta): [string, string][] {
    return [
        ['model_id', meta.modelId],
        ['dim', String(meta.dim)],
        ['quant', meta.quant],
        ['preprocess', meta.preprocess],
        ['label_set_version', String(meta.labelSetVersion)],
        ['updated_at', String(meta.updatedAt)],
        ['count', String(meta.count)],
    ]
}

/**
 * 从键值表还原向量缓存元信息，字段缺失或非法时返回 null。
 *
 * @param values `vector_meta` 的键值表
 * @returns 元信息；不完整或非法时为 null
 */
export function parseVectorMeta(values: ReadonlyMap<string, string>): VectorCacheMeta | null {
    const modelId = values.get('model_id')
    const quant = values.get('quant')
    if (!modelId || !quant) {
        return null
    }
    const dim = Number(values.get('dim'))
    const labelSetVersion = Number(values.get('label_set_version') ?? '0')
    const updatedAt = Number(values.get('updated_at'))
    const count = Number(values.get('count') ?? '0')
    if (!Number.isInteger(dim) || dim <= 0 || !Number.isFinite(updatedAt)) {
        return null
    }
    return {
        modelId,
        dim,
        quant,
        preprocess: values.get('preprocess') ?? '',
        labelSetVersion: Number.isInteger(labelSetVersion) ? labelSetVersion : 0,
        updatedAt,
        count: Number.isInteger(count) && count >= 0 ? count : 0,
    }
}
