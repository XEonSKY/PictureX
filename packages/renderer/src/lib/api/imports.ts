import type { ImportPreview } from '@picturex/contracts'
import { previewImportRoute, startImportRoute } from '@picturex/contracts'
import { createRequest, requestData } from './core'

/** 导入选项。 */
export interface ImportOptions {
    /** 内容重复时的处理方式：skip 跳过，rename 另存为新文件 */
    onDuplicate?: 'auto' | 'overwrite' | 'skip' | 'coexist'
    /** 导入成功后追加的标签 ID */
    autoTagIds?: string[]
}

/**
 * 启动导入任务。
 *
 * 一次拖入多个不相邻的对象时用 `sources` 携带其余路径，只建一个任务：
 * 同一相册同时只允许一个导入任务，多条并发请求会因相册锁冲突而失败。
 *
 * @param albumId 目标相册 ID
 * @param sourceRoot 主源，可以是目录或单个媒体文件
 * @param sources 额外的源（文件或目录）
 * @param options 重复策略与自动标签
 * @returns 新任务 ID
 */
export function startImport(
    albumId: string,
    sourceRoot: string,
    sources: string[] = [],
    options: ImportOptions = {},
): Promise<{ taskId: string }> {
    const body: {
        albumId: string
        sourceRoot: string
        sources?: string[]
        options?: ImportOptions
    } = { albumId, sourceRoot }
    if (sources.length > 0) {
        body.sources = sources
    }
    if (options.onDuplicate !== undefined || options.autoTagIds !== undefined) {
        body.options = options
    }
    return requestData<{ taskId: string }>(createRequest('POST', startImportRoute.path, { body }))
}

/**
 * 预览一次导入：文件数、总体积与可判定的重复数量。
 *
 * @param albumId 目标相册 ID
 * @param sourceRoot 主源
 * @param sources 额外的源
 * @returns 预览结果
 */
export function previewImport(
    albumId: string,
    sourceRoot: string,
    sources: string[] = [],
): Promise<ImportPreview> {
    const body: { albumId: string; sourceRoot: string; sources?: string[] } = {
        albumId,
        sourceRoot,
    }
    if (sources.length > 0) {
        body.sources = sources
    }
    return requestData<ImportPreview>(createRequest('POST', previewImportRoute.path, { body }))
}
