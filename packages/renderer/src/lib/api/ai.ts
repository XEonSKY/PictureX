import type {
    AiDevice,
    BenchmarkInferenceBody,
    BenchmarkInferenceResult,
    ModelList,
    TagAssetsBody,
    TagAssetsResult,
    VectorIndexStatus,
} from '@picturex/contracts'
import {
    benchmarkInferenceRoute,
    buildPath,
    deleteModelRoute,
    downloadWholeModelRoute,
    exportVectorCacheRoute,
    getAiDeviceRoute,
    getVectorIndexStatusRoute,
    listModelsRoute,
    startAlbumIndexRoute,
    tagAssetsRoute,
} from '@picturex/contracts'
import { createRequest, requestData } from './core'

/**
 * 读取 AI 推理设备。
 *
 * @returns 设备列表与当前激活设备
 */
export function getAiDevice(): Promise<AiDevice> {
    return requestData<AiDevice>(createRequest('GET', getAiDeviceRoute.path))
}

/**
 * 对相册资产执行 AI 索引：同一次任务写入标签与向量。
 *
 * @param albumId 相册 ID
 * @param seqs 可选资产序号
 * @param limit 最大处理数量
 * @param mode 索引方式，默认零样本
 * @param vectorOnly 是否只补向量而不重算标签
 * @returns 索引结果
 */
export function tagAlbumAssets(
    albumId: string,
    seqs?: number[],
    limit = 200,
    mode: TagAssetsBody['mode'] = 'zero-shot',
    vectorOnly = false,
): Promise<TagAssetsResult> {
    return requestData<TagAssetsResult>(
        createRequest('POST', buildPath(tagAssetsRoute, { albumId }), {
            body: {
                ...(seqs && seqs.length > 0 ? { seqs } : {}),
                limit,
                mode,
                ...(vectorOnly ? { vectorOnly } : {}),
            },
        }),
    )
}

/**
 * 下载模型全部缺失文件。
 *
 * @param modelId 模型 ID
 * @returns 后台下载任务 ID
 */
export function downloadModel(modelId: string): Promise<{ taskId: string }> {
    return requestData<{ taskId: string }>(
        createRequest('POST', buildPath(downloadWholeModelRoute, { modelId })),
    )
}

/**
 * 测试推理速度。
 *
 * @param body 引擎、设备与测量次数
 * @returns 测速结果
 */
export function benchmarkInference(
    body: BenchmarkInferenceBody,
): Promise<BenchmarkInferenceResult> {
    return requestData<BenchmarkInferenceResult>(
        createRequest('POST', benchmarkInferenceRoute.path, { body }),
    )
}

/**
 * 删除模型文件。
 *
 * @param modelId 模型 ID
 * @returns 更新后的模型列表
 */
export function deleteModel(modelId: string): Promise<ModelList> {
    return requestData<ModelList>(createRequest('DELETE', buildPath(deleteModelRoute, { modelId })))
}

/**
 * 读取模型列表与安装状态。
 *
 * @returns 模型列表
 */
export function listModels(): Promise<ModelList> {
    return requestData<ModelList>(createRequest('GET', listModelsRoute.path))
}
/**
 * 启动相册 AI 索引后台任务。
 *
 * 引擎侧会复用同一相册已排队或运行中的索引任务，重复调用不会叠加新任务。
 *
 * @param albumId 相册 ID
 * @returns 任务 ID
 */
export function startAlbumIndex(albumId: string): Promise<{ taskId: string }> {
    return requestData<{ taskId: string }>(
        createRequest('POST', buildPath(startAlbumIndexRoute, { albumId })),
    )
}

/**
 * 读取相册的向量索引状态。
 *
 * @param albumId 相册 ID
 * @returns 模型、维度、收录数量与缓存概况
 */
export function getVectorIndexStatus(albumId: string): Promise<VectorIndexStatus> {
    return requestData<VectorIndexStatus>(
        createRequest('GET', buildPath(getVectorIndexStatusRoute, { albumId })),
    )
}

/**
 * 把相册的向量索引缓存导出到相册根目录。
 *
 * @param albumId 相册 ID
 * @returns 导出后的索引状态
 */
export function exportVectorIndexCache(albumId: string): Promise<VectorIndexStatus> {
    return requestData<VectorIndexStatus>(
        createRequest('POST', buildPath(exportVectorCacheRoute, { albumId })),
    )
}
