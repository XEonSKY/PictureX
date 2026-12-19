import type {
    ExportFormat,
    AssetGroupList,
    AssetInfo,
    AssetPage,
    AssetSummary,
    ExportAssetsResult,
    SimilarAssets,
    TagList,
    VideoPlayback,
    VideoSprite,
    VideoTranscodeCancel,
} from '../../contracts'
import {
    batchAssetsRoute,
    buildPath,
    cancelAssetVideoRoute,
    buildQueryObject,
    cleanupDuplicateGroupRoute,
    copyAssetToAlbumRoute,
    deleteAssetRoute,
    exportAssetsRoute,
    favoriteAssetRoute,
    findSimilarAssetsRoute,
    getAssetInfoRoute,
    getAssetSpriteRoute,
    getAssetTagsRoute,
    getAssetVideoRoute,
    listAssetsRoute,
    listDuplicateGroupsRoute,
    listLibraryAssetsRoute,
    listSimilarGroupsRoute,
    purgeTrashRoute,
    renameAssetRoute,
    restoreAssetRoute,
    rewriteAssetRoute,
    setAssetTagsRoute,
} from '../../contracts'
import { createRequest, requestData } from './core'

/**
 * 资产分页单页数量。
 *
 * 列表是虚拟滚动，单页只影响 IPC 负载与取页次数：页越大滚动越少停顿。
 * 必须落在契约 `pageQuerySchema` 的 `limit` 上限（200）之内，否则整页请求会被判为参数非法。
 */
export const assetPageSize = '200'

/**
 * 读取资产分页。
 * @param albumId 相册 ID
 * @param options 游标、过滤与语义检索开关
 * @returns 资产分页
 */
export function listAssets(
    albumId: string,
    options: {
        cursor?: string
        trash?: boolean
        favorite?: boolean
        tagId?: string
        /** 多标签筛选：同时命中全部标签（AND） */
        tagIds?: string[]
        search?: string
        /** 开启后 search 作为自然语言查询，由引擎做语义检索 */
        semantic?: boolean
        sort?: 'takenAt' | 'addedAt' | 'seq'
        direction?: 'asc' | 'desc'
        /** 随机访问起点：跳过前 N 条，用于滚动条直接跳到目标区域 */
        offset?: number
        /** 取消信号；中止后引擎在途处理会被停掉 */
        signal?: AbortSignal
    } = {},
): Promise<AssetPage> {
    // 路径来自契约，查询参数统一收敛：参数名改动会在编译期暴露，而不是运行期 404。
    const path = buildPath(listAssetsRoute, { albumId })
    const query = buildQueryObject({
        limit: assetPageSize,
        cursor: options.cursor,
        trash: options.trash === true ? 'true' : undefined,
        favorite: options.favorite === true ? 'true' : undefined,
        tagId: options.tagId,
        tagIds: options.tagIds,
        search: options.search,
        semantic: options.semantic === true ? 'true' : undefined,
        sort: options.sort,
        direction: options.direction,
        offset: options.offset,
    })
    return requestData<AssetPage>(createRequest('GET', path, { query }), {
        signal: options.signal,
    })
}

/**
 * 以某张资产的向量为查询检索相册内相似图片。
 *
 * 只在该资产已建立 AI 索引时可用；未索引时引擎返回空结果。
 *
 * @param albumId 相册 ID
 * @param seq 查询资产序号
 * @param limit 返回条数上限
 * @returns 相似资产与相似度分数
 */
export function findSimilarAssets(
    albumId: string,
    seq: number,
    limit = 24,
): Promise<SimilarAssets> {
    return requestData<SimilarAssets>(
        createRequest(
            'GET',
            buildPath(findSimilarAssetsRoute, { albumId: albumId, seq: String(seq) }),
            {
                query: { limit: String(limit) },
            },
        ),
    )
}

/**
 * 读取全局图库资产。
 *
 * @param options 过滤与分页
 * @returns 资产分页
 */
export function listLibraryAssets(
    options: {
        cursor?: string
        favorite?: boolean
        tagId?: string
        /** 多标签筛选：同时命中全部标签（AND） */
        tagIds?: string[]
        search?: string
        /** 只看文件名带 Pixiv 作品号的资产 */
        pixiv?: boolean
        /** 单页条数上限；默认 assetPageSize */
        limit?: number
        /** 取消信号；中止后引擎在途处理会被停掉 */
        signal?: AbortSignal
    } = {},
): Promise<AssetPage> {
    const query = buildQueryObject({
        limit: options.limit ?? assetPageSize,
        cursor: options.cursor,
        favorite: options.favorite ? 'true' : undefined,
        tagId: options.tagId,
        tagIds: options.tagIds,
        search: options.search,
        pixiv: options.pixiv ? 'true' : undefined,
    })
    return requestData<AssetPage>(createRequest('GET', listLibraryAssetsRoute.path, { query }), {
        signal: options.signal,
    })
}

/**
 * 切换资产收藏状态。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param favorite 是否收藏
 * @returns 更新后的资产摘要
 */
export function setAssetFavorite(
    albumId: string,
    seq: number,
    favorite: boolean,
): Promise<AssetSummary> {
    return requestData<AssetSummary>(
        createRequest(
            'PATCH',
            buildPath(favoriteAssetRoute, { albumId: albumId, seq: String(seq) }),
            {
                body: { favorite },
            },
        ),
    )
}

/**
 * 把资产移入回收站。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 被删除的资产定位
 */
export function removeAsset(
    albumId: string,
    seq: number,
): Promise<{ albumId: string; seq: number }> {
    return requestData<{ albumId: string; seq: number }>(
        createRequest(
            'DELETE',
            buildPath(deleteAssetRoute, { albumId: albumId, seq: String(seq) }),
        ),
    )
}

/**
 * 从回收站恢复资产。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 恢复后的资产摘要
 */
export function restoreAsset(albumId: string, seq: number): Promise<AssetSummary> {
    return requestData<AssetSummary>(
        createRequest('POST', buildPath(restoreAssetRoute, { albumId: albumId, seq: String(seq) })),
    )
}

/**
 * 读取资产详情。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 资产详情
 */
export function getAssetInfo(albumId: string, seq: number): Promise<AssetInfo> {
    return requestData<AssetInfo>(
        createRequest('GET', buildPath(getAssetInfoRoute, { albumId: albumId, seq: String(seq) })),
    )
}

/**
 * 读取视频播放准备结果。
 *
 * 引擎会探测编码：Chromium 能直接解码时返回原文件地址，
 * 否则后台转码并返回进度，渲染层轮询直到 prepared 为 true。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 播放方式、地址与转码进度
 */
export function getAssetVideoPlayback(albumId: string, seq: number): Promise<VideoPlayback> {
    return requestData<VideoPlayback>(
        createRequest('GET', buildPath(getAssetVideoRoute, { albumId: albumId, seq: String(seq) })),
    )
}

/**
 * 取消指定视频的排队或运行中转码任务。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 是否成功取消
 */
export function cancelAssetVideoTranscode(
    albumId: string,
    seq: number,
): Promise<VideoTranscodeCancel> {
    return requestData<VideoTranscodeCancel>(
        createRequest(
            'DELETE',
            buildPath(cancelAssetVideoRoute, { albumId: albumId, seq: String(seq) }),
        ),
    )
}

/**
 * 读取视频时间轴雪碧图元数据。
 *
 * 首次调用由引擎均匀抽帧拼图，可能耗时数秒；结果按视频内容缓存。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 雪碧图签名地址、单帧尺寸与行列信息
 */
export function getAssetVideoSprite(albumId: string, seq: number): Promise<VideoSprite> {
    return requestData<VideoSprite>(
        createRequest(
            'GET',
            buildPath(getAssetSpriteRoute, { albumId: albumId, seq: String(seq) }),
        ),
    )
}

/**
 * 批量重命名模板。
 *
 * 引擎按入库顺序套用「前缀 + 连续序号 + 原扩展名」，只改显示名。
 */
interface BatchRenameTemplate {
    /** 文件名前缀 */
    prefix: string
    /** 起始序号 */
    start: number
    /** 序号补零位数，取值 1–6 */
    pad: number
}

/**
 * 批量操作的附加载荷。
 *
 * 打标签带 `tagIds`，重命名带 `rename`，其余操作不需要。
 */
export interface BatchAssetsOptions {
    /** 批量打标签的目标标签 ID，仅 action 为 tag 时使用 */
    tagIds?: string[]
    /** 标签写入方式，省略时为 replace */
    mode?: 'add' | 'remove' | 'replace'
    /** 批量重命名模板，仅 action 为 rename 时使用 */
    rename?: BatchRenameTemplate
}

/**
 * 重命名单个资产的显示文件名。
 *
 * 只改数据库里的 filename，不动磁盘上的文件。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param filename 新文件名，不含路径分隔符
 * @returns 更新后的资产摘要
 */
export function renameAsset(albumId: string, seq: number, filename: string): Promise<AssetSummary> {
    return requestData<AssetSummary>(
        createRequest(
            'PATCH',
            buildPath(renameAssetRoute, { albumId: albumId, seq: String(seq) }),
            {
                body: { filename },
            },
        ),
    )
}

/**
 * 用编辑后的图片覆盖资产原图。
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param dataUrl 编辑后的图片 data URL
 * @returns 更新后的资产摘要
 */
export async function rewriteAsset(
    albumId: string,
    seq: number,
    dataUrl: string,
): Promise<AssetSummary> {
    return requestData<AssetSummary>(
        createRequest(
            'POST',
            buildPath(rewriteAssetRoute, { albumId: albumId, seq: String(seq) }),
            {
                body: { dataUrl },
            },
        ),
    )
}

/**
 * 把资产复制到另一个相册。
 * @param albumId 源相册 ID
 * @param seq 源资产序号
 * @param targetAlbumId 目标相册 ID
 * @param dataUrl 可选的编辑结果；给值时存入编辑后的图片而不是原文件
 * @returns 目标相册中的新资产摘要
 */
export async function copyAssetToAlbum(
    albumId: string,
    seq: number,
    targetAlbumId: string,
    dataUrl?: string,
): Promise<AssetSummary> {
    return requestData<AssetSummary>(
        createRequest(
            'POST',
            buildPath(copyAssetToAlbumRoute, { albumId: albumId, seq: String(seq) }),
            {
                body: dataUrl === undefined ? { targetAlbumId } : { targetAlbumId, dataUrl },
            },
        ),
    )
}

/**
 * 批量操作资产。
 *
 * @param albumId 相册 ID
 * @param seqs 资产序号
 * @param action 操作；tag 必须带 tagIds，rename 必须带 rename
 * @param options 标签或重命名模板等附加载荷
 * @returns 影响数量
 */
export function batchAssets(
    albumId: string,
    seqs: number[],
    action: 'delete' | 'restore' | 'favorite' | 'unfavorite' | 'tag' | 'rename',
    options: BatchAssetsOptions = {},
): Promise<{ affected: number }> {
    const body: {
        seqs: number[]
        action: string
        tagIds?: string[]
        mode?: 'add' | 'remove' | 'replace'
        rename?: BatchRenameTemplate
    } = { seqs, action }
    if (options.tagIds !== undefined) {
        body.tagIds = options.tagIds
    }
    if (options.mode !== undefined) {
        body.mode = options.mode
    }
    if (options.rename !== undefined) {
        body.rename = options.rename
    }
    return requestData<{ affected: number }>(
        createRequest('POST', buildPath(batchAssetsRoute, { albumId: albumId }), { body }),
    )
}

/**
 * 读取重复项分组。
 *
 * @param albumId 相册 ID
 * @returns 分组列表
 */
export function listDuplicateGroups(albumId: string): Promise<AssetGroupList> {
    return requestData<AssetGroupList>(
        createRequest('GET', buildPath(listDuplicateGroupsRoute, { albumId: albumId })),
    )
}

/**
 * 读取相似分组，阈值取自设置。
 *
 * @param albumId 相册 ID
 * @returns 分组列表
 */
export function listSimilarGroups(albumId: string): Promise<AssetGroupList> {
    return requestData<AssetGroupList>(
        createRequest('GET', buildPath(listSimilarGroupsRoute, { albumId: albumId })),
    )
}

/**
 * 清理重复分组。
 *
 * @param albumId 相册 ID
 * @param seqs 分组内资产序号
 * @param keepSeq 保留的资产序号
 * @returns 被移除数量
 */
export function cleanupDuplicateGroup(
    albumId: string,
    seqs: number[],
    keepSeq: number,
): Promise<{ removed: number }> {
    return requestData<{ removed: number }>(
        createRequest('POST', buildPath(cleanupDuplicateGroupRoute, { albumId: albumId }), {
            body: { seqs, keepSeq },
        }),
    )
}

/**
 * 导出相册资产。
 *
 * @param albumId 相册 ID
 * @param targetDir 目标目录
 * @param seqs 可选资产序号
 * @returns 导出结果
 */
export function exportAlbumAssets(
    albumId: string,
    targetDir: string,
    options: { seqs?: number[]; format?: ExportFormat } = {},
): Promise<ExportAssetsResult> {
    const { seqs, format } = options
    return requestData<ExportAssetsResult>(
        createRequest('POST', buildPath(exportAssetsRoute, { albumId: albumId }), {
            body: {
                targetDir,
                ...(seqs && seqs.length > 0 ? { seqs } : {}),
                ...(format ? { format } : {}),
            },
        }),
    )
}

/**
 * 读取资产标签。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 标签列表
 */
export function getAssetTags(albumId: string, seq: number): Promise<TagList> {
    return requestData<TagList>(
        createRequest('GET', buildPath(getAssetTagsRoute, { albumId: albumId, seq: String(seq) })),
    )
}

/**
 * 设置资产标签（全量覆盖）。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param names 标签名列表
 * @returns 更新后的标签列表
 */
export function setAssetTags(albumId: string, seq: number, names: string[]): Promise<TagList> {
    return requestData<TagList>(
        createRequest('PUT', buildPath(setAssetTagsRoute, { albumId: albumId, seq: String(seq) }), {
            body: { names },
        }),
    )
}

/**
 * 清理回收站资产（同时删除磁盘文件）。
 *
 * @param albumId 相册 ID
 * @param seqs 可选资产序号
 * @returns 清理数量
 */
export function purgeTrash(albumId: string, seqs?: number[]): Promise<{ removed: number }> {
    return requestData<{ removed: number }>(
        createRequest('DELETE', buildPath(purgeTrashRoute, { albumId: albumId }), {
            body: seqs && seqs.length > 0 ? { seqs } : {},
        }),
    )
}
