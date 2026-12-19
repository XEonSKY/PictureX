import type { AlbumPage, AlbumSummary, ProbeAlbumFolder, StartAlbumAnalyze } from '../../contracts'
import {
    buildPath,
    buildQueryObject,
    createAlbumRoute,
    deleteAlbumRoute,
    linkExternalFileRoute,
    listAlbumsRoute,
    probeAlbumFolderRoute,
    rescanLinkedAlbumRoute,
    setAlbumCoverRoute,
    setAlbumKindRoute,
    startAlbumAnalyzeRoute,
    updateAlbumRoute,
    verifyLinkedAlbumRoute,
} from '../../contracts'
import { createRequest, requestData } from './core'

/** 相册列表排序字段：最近更新、名称、创建时间、资产数。 */
export type AlbumListSort = 'updated' | 'name' | 'created' | 'assets'

/** 相册列表排序方向。 */
export type AlbumListDirection = 'asc' | 'desc'

/** 相册列表查询参数；空值不写进查询串，交给引擎走默认行为。 */
export interface ListAlbumsOptions {
    /** keyset 游标 */
    cursor?: string
    /** 名称关键词，引擎按字面量 LIKE 匹配 */
    search?: string
    /** 排序字段 */
    sort?: AlbumListSort
    /** 排序方向 */
    direction?: AlbumListDirection
    /** 单页条数上限；默认 60 */
    limit?: number
    /** 取消信号；中止后引擎在途处理会被停掉 */
    signal?: AbortSignal
}

/**
 * 读取相册分页。
 *
 * 关键词、排序与方向都可省略：省略时引擎按「最近更新倒序」返回，
 * 与加入筛选前的历史行为一致。
 *
 * @param options 游标、名称关键词、排序字段与方向
 * @returns 相册分页
 */
export function listAlbums(options: ListAlbumsOptions = {}): Promise<AlbumPage> {
    const query = buildQueryObject({
        limit: String(options.limit ?? 60),
        cursor: options.cursor,
        search: options.search,
        sort: options.sort,
        direction: options.direction,
    })
    return requestData<AlbumPage>(createRequest('GET', listAlbumsRoute.path, { query }), {
        signal: options.signal,
    })
}

/**
 * 创建相册。
 *
 * @param name 相册名
 * @param rootPath 可选的目标目录；linked 形态下必填
 * @param mode 相册形态：owned 在所选文件夹内创建 `.px`，linked 只关联已有文件夹
 * @returns 新相册摘要
 */
export function createAlbum(
    name: string,
    rootPath?: string,
    mode: 'owned' | 'linked' = 'owned',
): Promise<AlbumSummary> {
    const body: Record<string, string> = { name, mode }
    if (rootPath) {
        body['rootPath'] = rootPath
    }
    return requestData<AlbumSummary>(createRequest('POST', createAlbumRoute.path, { body }))
}

/**
 * 探测文件夹状态：是否存在、是否已有相册数据、是否已登记。
 *
 * 关联前用于提示用户数据将落在哪里，不产生任何写入。
 *
 * @param rootPath 待探测的文件夹绝对路径
 * @returns 目录状态
 */
export function probeAlbumFolder(rootPath: string): Promise<ProbeAlbumFolder> {
    return requestData<ProbeAlbumFolder>(
        createRequest('POST', probeAlbumFolderRoute.path, { body: { rootPath } }),
    )
}

/**
 * 把外部文件关联进全局相册。
 *
 * @param path 文件绝对路径
 * @returns 承接该文件的关联相册与序号
 */
export function linkExternalFile(path: string): Promise<{
    albumId: string
    seq: number
    filename: string
    created: boolean
}> {
    return requestData(createRequest('POST', linkExternalFileRoute.path, { body: { path } }))
}

/**
 * 校验关联相册，解除已消失文件的关联。
 *
 * @param albumId 相册 ID
 * @returns 解除关联的资产数
 */
export function verifyLinkedAlbum(albumId: string): Promise<{ removed: number }> {
    return requestData(
        createRequest('POST', buildPath(verifyLinkedAlbumRoute, { albumId }), {
            body: {},
        }),
    )
}

/**
 * 转换相册形态：关联相册与内置相册互相转换。
 *
 * @param albumId 相册 ID
 * @param kind 目标形态
 * @returns 转换后的相册摘要
 */
export function setAlbumKind(albumId: string, kind: 'owned' | 'linked'): Promise<AlbumSummary> {
    return requestData<AlbumSummary>(
        createRequest('POST', buildPath(setAlbumKindRoute, { albumId }), { body: { kind } }),
    )
}

/**
 * 重新扫描关联相册的源文件夹：登记新文件并解除失效文件。
 *
 * @param albumId 相册 ID
 * @returns 新增、解除与修改数量
 */
export function rescanLinkedAlbum(
    albumId: string,
): Promise<{ added: number; removed: number; modified: number }> {
    return requestData(
        createRequest('POST', buildPath(rescanLinkedAlbumRoute, { albumId }), {
            body: {},
        }),
    )
}

/**
 * 重命名相册。
 *
 * @param albumId 相册 ID
 * @param name 新名称
 * @returns 更新后的相册摘要
 */
export function renameAlbum(albumId: string, name: string): Promise<AlbumSummary> {
    return requestData<AlbumSummary>(
        createRequest('PATCH', buildPath(updateAlbumRoute, { albumId }), {
            body: { name },
        }),
    )
}

/**
 * 启动相册分析任务：按相册当前待分析状态补齐缩略图、pHash 与 LQIP。
 *
 * 引擎侧会复用同一相册已排队或运行中的分析任务，重复调用不会叠加新任务；
 * 没有待分析资产时返回 `taskId: null`。
 *
 * @param albumId 相册 ID
 * @returns 任务 ID 与待分析数量
 */
export function startAlbumAnalyze(albumId: string): Promise<StartAlbumAnalyze> {
    return requestData<StartAlbumAnalyze>(
        createRequest('POST', buildPath(startAlbumAnalyzeRoute, { albumId })),
    )
}

/**
 * 从应用中移除相册（不删除磁盘文件）。
 *
 * @param albumId 相册 ID
 * @returns 被移除的相册 ID
 */
export function removeAlbum(albumId: string): Promise<{ id: string }> {
    return requestData<{ id: string }>(
        createRequest('DELETE', buildPath(deleteAlbumRoute, { albumId })),
    )
}

/**
 * 设置相册封面。
 *
 * @param albumId 相册 ID
 * @param seq 封面资产序号，null 表示恢复自动
 * @returns 更新后的相册摘要
 */
export function setAlbumCover(albumId: string, seq: number | null): Promise<AlbumSummary> {
    return requestData<AlbumSummary>(
        createRequest('PATCH', buildPath(setAlbumCoverRoute, { albumId }), {
            body: { seq },
        }),
    )
}
