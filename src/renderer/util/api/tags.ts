import type {
    ExportTagsResult,
    ImportTagsResult,
    TagPage,
    TagQuery,
    TagSummary,
    UpdateTagBody,
} from '../../contracts'
import {
    buildQueryObject,
    createGlobalTagRoute,
    deleteAlbumTagRoute,
    deleteGlobalTagRoute,
    exportTagsRoute,
    importTagsRoute,
    listAlbumTagsRoute,
    listGlobalTagsRoute,
    mergeGlobalTagRoute,
    updateAlbumTagRoute,
    updateGlobalTagRoute,
} from '../../contracts/commands'
import { createRequest, requestData } from './core'

/** 相册标签面板一次取满契约上限，面板本身不分页。 */
const ALBUM_TAG_PAGE_LIMIT = 500

/**
 * 读取相册标签列表。
 *
 * 相册标签面板一次要展示整册标签，因此默认按契约上限取一页，避免超过默认条数时被静默截断。
 *
 * @param albumId 相册 ID
 * @param query 关键字、排序、单页条数与游标
 * @returns 标签分页
 */
export function listAlbumTags(albumId: number, query: TagQuery = {}): Promise<TagPage> {
    return requestData<TagPage>(
        createRequest(
            listAlbumTagsRoute,
            { albumId },
            {
                query: buildQueryObject({
                    limit: String(query.limit ?? ALBUM_TAG_PAGE_LIMIT),
                    search: query.search,
                    sort: query.sort,
                    cursor: query.cursor,
                }),
            },
        ),
    )
}

/**
 * 在相册内重命名标签，只改本相册图片的标签关联。
 *
 * @param albumId 相册 ID
 * @param tagId 原标签 ID
 * @param displayName 新显示名
 * @returns 新标签摘要
 * @throws {EngineRequestError} 标签不存在或名称为空时抛出
 */
export function renameAlbumTag(
    albumId: number,
    tagId: string,
    displayName: string,
): Promise<TagSummary> {
    return requestData<TagSummary>(
        createRequest(
            updateAlbumTagRoute,
            { albumId, tagId },
            {
                body: { displayName },
            },
        ),
    )
}

/**
 * 在相册内删除标签，只解除本相册图片的绑定。
 *
 * @param albumId 相册 ID
 * @param tagId 标签 ID
 * @returns 解除数量与标签是否被全局删除
 * @throws {EngineRequestError} 标签不存在时抛出
 */
export function deleteAlbumTag(
    albumId: number,
    tagId: string,
): Promise<{ id: string; removed: number; deleted: boolean }> {
    return requestData<{ id: string; removed: number; deleted: boolean }>(
        createRequest(deleteAlbumTagRoute, { albumId, tagId }),
    )
}

/**
 * 创建全局标签。
 *
 * @param name 标签名
 * @param color 可选颜色
 * @returns 标签摘要
 */
export function createTag(name: string, color?: string): Promise<TagSummary> {
    return requestData<TagSummary>(
        createRequest(
            createGlobalTagRoute,
            {},
            {
                body: color ? { name, color } : { name },
            },
        ),
    )
}

/**
 * 重命名全局标签。
 *
 * @param tagId 标签 ID
 * @param displayName 新显示名
 * @returns 更新后的标签
 */
export function renameTag(tagId: string, displayName: string): Promise<TagSummary> {
    return requestData<TagSummary>(
        createRequest(
            updateGlobalTagRoute,
            { tagId },
            {
                body: { displayName },
            },
        ),
    )
}

/**
 * 更新全局标签的显示名与颜色。
 *
 * 颜色语义由调用方决定：省略 color 表示不改，传 null 表示清除颜色。
 *
 * @param tagId 标签 ID
 * @param body 更新内容，displayName 必填
 * @returns 更新后的标签
 * @throws {EngineRequestError} 标签不存在或颜色格式非法时抛出
 */
export function updateGlobalTag(tagId: string, body: UpdateTagBody): Promise<TagSummary> {
    return requestData<TagSummary>(createRequest(updateGlobalTagRoute, { tagId }, { body }))
}

/**
 * 删除全局标签。
 *
 * @param tagId 标签 ID
 * @returns 被删除的标签 ID
 */
export function deleteTag(tagId: string): Promise<{ id: string }> {
    return requestData<{ id: string }>(createRequest(deleteGlobalTagRoute, { tagId }))
}

/**
 * 合并全局标签。
 *
 * @param sourceId 源标签 ID
 * @param targetId 目标标签 ID
 * @returns 合并后的资产数量
 */
export function mergeTag(sourceId: string, targetId: string): Promise<{ count: number }> {
    return requestData<{ count: number }>(
        createRequest(
            mergeGlobalTagRoute,
            { tagId: sourceId },
            {
                body: { targetId },
            },
        ),
    )
}

/**
 * 分页读取全局标签。
 *
 * 搜索、排序与分页都交给引擎，前端不再把全部标签读进内存再过滤；
 * 省略参数时按资产数降序取第一页。
 *
 * @param query 关键字、排序、单页条数与游标
 * @returns 标签分页
 */
export function listGlobalTags(query: TagQuery = {}): Promise<TagPage> {
    return requestData<TagPage>(
        createRequest(
            listGlobalTagsRoute,
            {},
            {
                query: buildQueryObject({
                    search: query.search,
                    sort: query.sort,
                    limit: query.limit === undefined ? undefined : String(query.limit),
                    cursor: query.cursor,
                }),
            },
        ),
    )
}

/**
 * 把全部全局标签导出为目标目录下的 JSON 文件。
 *
 * 导出内容只含名称、显示名与颜色，不含资产绑定关系。
 *
 * @param targetDir 目标目录绝对路径
 * @returns 实际写入路径与条目数
 * @throws {EngineRequestError} 目录不可写时抛出
 */
export function exportTags(targetDir: string): Promise<ExportTagsResult> {
    return requestData<ExportTagsResult>(
        createRequest(exportTagsRoute, {}, { body: { targetDir } }),
    )
}

/**
 * 从 JSON 文件导入全局标签。
 *
 * @param path 标签 JSON 文件的绝对路径
 * @param mode merge 只新增与更新同名标签；replace 先清空全部标签再导入
 * @returns 新增、更新、删除与跳过的条目数
 * @throws {EngineRequestError} 文件不存在或格式非法时抛出
 */
export function importTags(
    path: string,
    mode: 'merge' | 'replace' = 'merge',
): Promise<ImportTagsResult> {
    return requestData<ImportTagsResult>(
        createRequest(importTagsRoute, {}, { body: { path, mode } }),
    )
}
