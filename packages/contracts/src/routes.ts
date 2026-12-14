import {
    pluginInstallBodySchema,
    pluginListSchema,
    pluginParamsSchema,
    pluginPreviewSchema,
    pluginSettingsStateSchema,
    pluginSettingsUpdateBodySchema,
    pluginSummarySchema,
    pluginToggleBodySchema,
    pluginUninstallBodySchema,
} from './plugin'
import { z } from 'zod'
import {
    aiDeviceSchema,
    albumCoverBodySchema,
    albumIdSchema,
    albumListQuerySchema,
    albumPageSchema,
    albumParamsSchema,
    albumSummarySchema,
    assetGroupListSchema,
    assetInfoSchema,
    assetPageSchema,
    assetParamsSchema,
    assetPixivSchema,
    assetSortSchema,
    assetSummarySchema,
    batchAssetsBodySchema,
    batchAssetsResultSchema,
    benchmarkInferenceBodySchema,
    benchmarkInferenceResultSchema,
    cleanupGroupBodySchema,
    cleanupGroupResultSchema,
    clearCacheBodySchema,
    clearCacheResultSchema,
    clearLogsResultSchema,
    clearTasksBodySchema,
    clearTasksResultSchema,
    copyAssetToAlbumBodySchema,
    createAlbumBodySchema,
    createTagBodySchema,
    exportAssetsBodySchema,
    exportAssetsResultSchema,
    exportLogsResultSchema,
    exportTagsBodySchema,
    exportTagsResultSchema,
    favoriteAssetBodySchema,
    framePreviewSchema,
    frameQuerySchema,
    fsEntriesSchema,
    fsPathBodySchema,
    fsStatSchema,
    healthSchema,
    importTagsBodySchema,
    importTagsResultSchema,
    linkExternalFileBodySchema,
    linkExternalFileSchema,
    logFileContentSchema,
    logFileListSchema,
    markMessagesReadBodySchema,
    markMessagesReadResultSchema,
    mergeTagBodySchema,
    modelFileParamsSchema,
    modelListSchema,
    modelSourceTestSchema,
    pageQuerySchema,
    probeAlbumFolderBodySchema,
    probeAlbumFolderSchema,
    pixivAssetSyncBodySchema,
    renameAlbumTagBodySchema,
    pixivAuthorDetailSchema,
    pixivAuthorPageSchema,
    pixivAuthorsQuerySchema,
    pixivBookmarkBodySchema,
    pixivBookmarkResultSchema,
    pixivBookmarksBodySchema,
    pixivBookmarksResultSchema,
    pixivMeSchema,
    pixivCacheClearBodySchema,
    pixivCacheStatsSchema,
    pixivConnectionBodySchema,
    pixivConnectionTestSchema,
    pixivDownloadBodySchema,
    pixivExportResultSchema,
    pixivImportResultSchema,
    pixivFeedQuerySchema,
    pixivSearchQuerySchema,
    pixivSearchSuggestQuerySchema,
    pixivSearchSuggestSchema,
    pixivTrendingTagsSchema,
    pixivCommentPageSchema,
    pixivCommentAddBodySchema,
    pixivCommentAddResultSchema,
    pixivSpotlightPageSchema,
    pixivSpotlightArticleQuerySchema,
    pixivSpotlightArticleSchema,
    pixivUserSearchQuerySchema,
    pixivBookmarkTagsSchema,
    pixivFillBodySchema,
    pixivFillResultSchema,
    pixivFollowBodySchema,
    pixivFollowResultSchema,
    pixivIllustDetailSchema,
    pixivIllustPageSchema,
    pixivImageBodySchema,
    pixivImageResultSchema,
    pixivAuthCodeBodySchema,
    pixivLoginBodySchema,
    pixivMeBookmarksQuerySchema,
    pixivUserListQuerySchema,
    pixivUserPageSchema,
    pixivOnlineWorkPageSchema,
    pixivOnlineWorksQuerySchema,
    pixivOverviewSchema,
    pixivProfileRefreshBodySchema,
    pixivRestoreBodySchema,
    pixivRestoreResultSchema,
    pixivStatusSchema,
    pixivSyncBodySchema,
    pixivTagDetailSchema,
    pixivTagPageSchema,
    pixivTagsQuerySchema,
    pixivWorkDetailSchema,
    pixivWorkPageSchema,
    pixivWorksQuerySchema,
    pixivWorkTagListSchema,
    purgeThumbnailsResultSchema,
    purgeTrashBodySchema,
    purgeTrashResultSchema,
    removedAlbumSchema,
    removedAssetSchema,
    renameAssetBodySchema,
    rescanLinkedAlbumSchema,
    rewriteAssetBodySchema,
    setAlbumKindBodySchema,
    setAlbumPixivModeBodySchema,
    setAssetTagsBodySchema,
    setPixivWorkTagsBodySchema,
    settingsSchema,
    similarAssetsSchema,
    sortDirectionSchema,
    startAlbumAnalyzeSchema,
    importPreviewBodySchema,
    importPreviewSchema,
    startImportBodySchema,
    startImportSchema,
    startLongTaskSchema,
    storageInfoSchema,
    systemDiagnosticsSchema,
    systemInfoSchema,
    createSystemMessageBodySchema,
    systemMessagePageSchema,
    systemMessageSchema,
    systemMessagesQuerySchema,
    tagAssetsBodySchema,
    tagAssetsResultSchema,
    tagListSchema,
    tagPageSchema,
    tagQuerySchema,
    tagSummarySchema,
    taskPageSchema,
    taskSchema,
    taskStatusSchema,
    thumbnailSizeSchema,
    ugoiraMetaSchema,
    ugoiraResultSchema,
    updateAlbumBodySchema,
    updateTagBodySchema,
    vectorIndexStatusSchema,
    verifyLinkedAlbumSchema,
    videoPlaybackSchema,
    warmThumbnailsBodySchema,
    warmThumbnailsResultSchema,
} from './schemas'
import { defineRoute, type RouteSchema } from './router'

// 补全结果的 schema 供引擎与渲染层直接复用，避免各自重复声明。
export { pixivRestoreResultSchema }

/** 路由超时语义：默认短超时用于普通读操作，长超时用于分钟级同步任务。 */
export type RouteTimeoutClass = 'default' | 'long'

/** 已登记的长耗时路由匹配项。 */
interface LongRouteMatcher {
    /** 请求方法 */
    readonly method: RouteSchema['method']
    /** 路由模板按段拆分 */
    readonly segments: readonly string[]
}

const longRouteMatchers: LongRouteMatcher[] = []

/**
 * 判断实际路径是否匹配路由模板。
 *
 * @param pattern 路由模板段（`:` 开头的段视为路径参数）
 * @param actual 实际路径段
 * @returns 是否匹配
 */
function matchesRoutePattern(pattern: readonly string[], actual: readonly string[]): boolean {
    if (pattern.length !== actual.length) {
        return false
    }
    return pattern.every((segment, index) => segment.startsWith(':') || segment === actual[index])
}

/**
 * 声明一条带超时语义的路由，并登记长耗时路由供 preload 解析。
 *
 * 超时属于路由定义的一部分，调用方通过 `resolveRouteTimeout` 读取契约，
 * 不再按路径后缀猜测，避免新增长任务路由时漏配。
 *
 * @typeParam R 路由定义的具体字面量类型
 * @param route 路由定义与超时语义
 * @returns 原样返回的路由定义
 */
function defineTimedRoute<const R extends RouteSchema & { readonly timeout: RouteTimeoutClass }>(
    route: R,
): R {
    if (route.timeout === 'long') {
        longRouteMatchers.push({
            method: route.method,
            segments: route.path === '/' ? [] : route.path.slice(1).split('/'),
        })
    }
    return defineRoute(route)
}

/**
 * 按请求方法与路径解析超时语义。
 *
 * 未登记或未匹配的路由统一返回默认短超时，保证新增路由不会误用长超时。
 *
 * @param method 请求方法
 * @param path 请求路径，可带查询串
 * @returns 超时语义
 */
export function resolveRouteTimeout(
    method: RouteSchema['method'],
    path: string,
): RouteTimeoutClass {
    const queryIndex = path.indexOf('?')
    const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex)
    if (!pathname.startsWith('/')) {
        return 'default'
    }
    const actual = pathname === '/' ? [] : pathname.slice(1).split('/')
    for (const matcher of longRouteMatchers) {
        if (matcher.method === method && matchesRoutePattern(matcher.segments, actual)) {
            return 'long'
        }
    }
    return 'default'
}

/** 健康检查路由。 */
export const healthRoute = defineRoute({
    method: 'GET',
    path: '/health',
    response: healthSchema,
})

/** 相册列表路由：支持关键词搜索与排序。 */
export const listAlbumsRoute = defineRoute({
    method: 'GET',
    path: '/albums',
    query: albumListQuerySchema,
    response: albumPageSchema,
})

/** 创建相册路由。 */
export const createAlbumRoute = defineRoute({
    method: 'POST',
    path: '/albums',
    body: createAlbumBodySchema,
    response: albumSummarySchema,
})

/** 相册文件夹探测路由：关联前判断目录是否存在、是否已有相册数据。 */
export const probeAlbumFolderRoute = defineRoute({
    method: 'POST',
    path: '/albums/probe',
    body: probeAlbumFolderBodySchema,
    response: probeAlbumFolderSchema,
})

/** 资产列表路由。 */
export const listAssetsRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets',
    params: z.object({ albumId: albumIdSchema }),
    query: pageQuerySchema.extend({
        sort: assetSortSchema,
        direction: sortDirectionSchema,
        tagId: z.string().optional(),
        /** 多标签筛选：逗号分隔的标签 ID，语义为同时命中（AND） */
        tagIds: z.string().max(1000).optional(),
        trash: z.enum(['true', 'false']).optional(),
        favorite: z.enum(['true', 'false']).optional(),
        search: z.string().trim().max(200).optional(),
        /** 开启后按语义检索，search 作为自然语言查询 */
        semantic: z.enum(['true', 'false']).optional(),
        /** 随机访问起点：按当前排序跳过前 N 条，用于虚拟滚动直接定位到目标区域 */
        offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
    }),
    response: assetPageSchema,
})

/** 全局图库资产路由。 */
export const listLibraryAssetsRoute = defineRoute({
    method: 'GET',
    path: '/library/assets',
    query: pageQuerySchema.extend({
        favorite: z.enum(['true', 'false']).optional(),
        tagId: z.string().optional(),
        /** 多标签筛选：逗号分隔的标签 ID，语义为同时命中（AND） */
        tagIds: z.string().max(1000).optional(),
        search: z.string().trim().max(200).optional(),
        /** 只看文件名带 Pixiv 作品号（{id}_p{n}）的资产；引擎粗筛、渲染层精确判定 */
        pixiv: z.enum(['true', 'false']).optional(),
    }),
    response: assetPageSchema,
})

/** 相册重命名路由。 */
export const updateAlbumRoute = defineRoute({
    method: 'PATCH',
    path: '/albums/:albumId',
    params: albumParamsSchema,
    body: updateAlbumBodySchema,
    response: albumSummarySchema,
})

/** 相册 Pixiv 模式开关路由。 */
export const setAlbumPixivModeRoute = defineRoute({
    method: 'PATCH',
    path: '/albums/:albumId/pixiv-mode',
    params: albumParamsSchema,
    body: setAlbumPixivModeBodySchema,
    response: albumSummarySchema,
})

/** 相册形态转换路由：关联相册与内置相册互相转换。 */
export const setAlbumKindRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/kind',
    params: albumParamsSchema,
    body: setAlbumKindBodySchema,
    response: albumSummarySchema,
})

/** 关联外部文件路由：内置查看器打开的文件自动进入全局相册。 */
export const linkExternalFileRoute = defineRoute({
    method: 'POST',
    path: '/library/link',
    body: linkExternalFileBodySchema,
    response: linkExternalFileSchema,
})

/** 关联相册校验路由：处理已消失的文件。 */
export const verifyLinkedAlbumRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/verify',
    params: albumParamsSchema,
    response: verifyLinkedAlbumSchema,
})

/** 关联相册重新扫描路由：登记新文件并解除失效文件。 */
export const rescanLinkedAlbumRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/rescan',
    params: albumParamsSchema,
    response: rescanLinkedAlbumSchema,
})

/** 相册移除路由。 */
export const deleteAlbumRoute = defineRoute({
    method: 'DELETE',
    path: '/albums/:albumId',
    params: albumParamsSchema,
    response: removedAlbumSchema,
})

/** 收藏资产路由。 */
export const favoriteAssetRoute = defineRoute({
    method: 'PATCH',
    path: '/albums/:albumId/assets/:seq/favorite',
    params: assetParamsSchema,
    body: favoriteAssetBodySchema,
    response: assetPageSchema.shape.items.element,
})

/** 删除资产路由（软删除进回收站）。 */
export const deleteAssetRoute = defineRoute({
    method: 'DELETE',
    path: '/albums/:albumId/assets/:seq',
    params: assetParamsSchema,
    response: removedAssetSchema,
})

/** 恢复资产路由。 */
export const restoreAssetRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/assets/:seq/restore',
    params: assetParamsSchema,
    response: assetPageSchema.shape.items.element,
})

/** 资产标签查询路由。 */
export const getAssetTagsRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/tags',
    params: assetParamsSchema,
    response: tagListSchema,
})

/** 资产原始媒体文件信息路由：供桌面协议解析真实文件路径。 */
export const getAssetMediaRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/media',
    params: assetParamsSchema,
    response: z.object({
        /** 媒体根目录绝对路径，供主进程做真实路径校验 */
        root: z.string().min(1),
        /** 解析后的媒体文件绝对路径 */
        path: z.string().min(1),
        /** 文件 MIME 类型 */
        mime: z.string().min(1),
    }),
})

/** 资产缩略图数据路由：供桌面协议按档位读取 JPEG 字节。 */
export const getAssetThumbnailRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/thumbnails/:size',
    params: assetParamsSchema.extend({ size: z.coerce.number().pipe(thumbnailSizeSchema) }),
    query: z.object({
        /** 只查询 pack 版本与回退标记，不返回图片字节 */
        meta: z.enum(['true']).optional(),
    }),
    response: z.object({
        /** 原始 JPEG 字节；仅查询元信息时为 null */
        bytes: z
            .custom<Uint8Array>((value) => value instanceof Uint8Array, {
                error: '必须是字节数组',
            })
            .nullable(),
        /** pack 物理版本，主进程据此让缓存失效 */
        revision: z.string().min(1),
        /** 是否由其他档位就近回退 */
        fallback: z.boolean(),
        /** 实际命中的档位 */
        size: z.number().int().positive(),
    }),
})

/** 视频播放准备路由：返回直出地址，或转码任务的状态与进度。 */
export const getAssetVideoRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/video',
    params: assetParamsSchema,
    response: videoPlaybackSchema,
})

/** 相似图片检索路由：以某张资产的向量为查询，返回相册内最相似的资产。 */
export const findSimilarAssetsRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/similar',
    params: assetParamsSchema,
    query: z.object({ limit: z.coerce.number().int().min(1).max(60).optional() }),
    response: similarAssetsSchema,
})

/** 资产详情路由。 */
export const getAssetInfoRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/info',
    params: assetParamsSchema,
    response: assetInfoSchema,
})

/** 资产关联的 Pixiv 作品信息路由：只读本地缓存，不请求上游。 */
export const getAssetPixivRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/pixiv',
    params: assetParamsSchema,
    response: assetPixivSchema,
})

/**
 * 单作品 Pixiv 同步路由：同步执行一次上游详情，不进任务中心。
 *
 * 本地已有完整作品信息且未要求 refresh 时直接返回本地结果，不请求上游；
 * 失败重试与超时都沿用 Pixiv 客户端的既有节奏，因此按长耗时路由登记。
 */
export const syncAssetPixivRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/assets/:seq/pixiv/sync',
    params: assetParamsSchema,
    body: pixivAssetSyncBodySchema,
    response: assetPixivSchema,
    timeout: 'long',
})

/**
 * 视频预览帧路由：按时间点抽一帧并返回签名地址，结果按 500ms 归档缓存。
 *
 * 首次抽帧要起 ffmpeg（最坏两次尝试），按长耗时路由登记，避免 10 秒短超时误报失败；
 * 命中缓存时与普通读操作一样快。
 */
export const getAssetFrameRoute = defineTimedRoute({
    method: 'GET',
    path: '/albums/:albumId/assets/:seq/frame',
    params: assetParamsSchema,
    query: frameQuerySchema,
    response: framePreviewSchema,
    timeout: 'long',
})

/** 重命名单个资产路由：只改 filename，不动磁盘文件名。 */
export const renameAssetRoute = defineRoute({
    method: 'PATCH',
    path: '/albums/:albumId/assets/:seq',
    params: assetParamsSchema,
    body: renameAssetBodySchema,
    response: assetSummarySchema,
})

/**
 * 覆盖保存资产原图路由。
 *
 * 用编辑后的图片替换媒体文件本身，并同步刷新尺寸、大小、哈希与缩略图缓存；
 * 解码与重编码可能耗时，按长耗时路由处理。
 */
export const rewriteAssetRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/assets/:seq/rewrite',
    params: assetParamsSchema,
    body: rewriteAssetBodySchema,
    response: assetSummarySchema,
    timeout: 'long',
})

/**
 * 另存到其它相册路由。
 *
 * 复制原文件到目标相册媒体目录并登记为新资产，标签与 Pixiv 关联一并复制。
 */
export const copyAssetToAlbumRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/assets/:seq/copy-to',
    params: assetParamsSchema,
    body: copyAssetToAlbumBodySchema,
    response: assetSummarySchema,
    timeout: 'long',
})

/** 运行诊断路由：数据库、缩略图、向量、日志与任务分布。 */
export const getDiagnosticsRoute = defineRoute({
    method: 'GET',
    path: '/system/diagnostics',
    response: systemDiagnosticsSchema,
})

/** 批量资产操作路由。 */
export const batchAssetsRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/assets/batch',
    params: albumParamsSchema,
    body: batchAssetsBodySchema,
    response: batchAssetsResultSchema,
    timeout: 'long',
})

/** 设置相册封面路由。 */
export const setAlbumCoverRoute = defineRoute({
    method: 'PATCH',
    path: '/albums/:albumId/cover',
    params: albumParamsSchema,
    body: albumCoverBodySchema,
    response: albumSummarySchema,
})

/** 资产标签设置路由。 */
export const setAssetTagsRoute = defineRoute({
    method: 'PUT',
    path: '/albums/:albumId/assets/:seq/tags',
    params: assetParamsSchema,
    body: setAssetTagsBodySchema,
    response: tagListSchema,
})

/** 重复项分组路由。 */
export const listDuplicateGroupsRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/groups/duplicates',
    params: albumParamsSchema,
    response: assetGroupListSchema,
})

/** 相似分组路由。 */
export const listSimilarGroupsRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/groups/similar',
    params: albumParamsSchema,
    query: z.object({ maxDistance: z.coerce.number().int().min(0).max(64).optional() }),
    response: assetGroupListSchema,
})

/** 重复项清理路由。 */
export const cleanupDuplicateGroupRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/groups/duplicates/cleanup',
    params: albumParamsSchema,
    body: cleanupGroupBodySchema,
    response: cleanupGroupResultSchema,
})

/** 导出资产路由。 */
export const exportAssetsRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/exports',
    params: albumParamsSchema,
    body: exportAssetsBodySchema,
    response: exportAssetsResultSchema,
    timeout: 'long',
})

/** 目录列表路由。 */
export const listDirectoryRoute = defineRoute({
    method: 'POST',
    path: '/fs/list',
    body: fsPathBodySchema,
    response: fsEntriesSchema,
})

/** 路径状态路由。 */
export const statPathRoute = defineRoute({
    method: 'POST',
    path: '/fs/stat',
    body: fsPathBodySchema,
    response: fsStatSchema,
})

/** AI 设备路由。 */
export const getAiDeviceRoute = defineRoute({
    method: 'GET',
    path: '/ai/device',
    response: aiDeviceSchema,
})

/** 推理测速路由。 */
export const benchmarkInferenceRoute = defineTimedRoute({
    method: 'POST',
    path: '/ai/benchmark',
    body: benchmarkInferenceBodySchema,
    response: benchmarkInferenceResultSchema,
    timeout: 'long',
})

/** AI 打标路由。 */
export const tagAssetsRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/ai/tag',
    params: albumParamsSchema,
    body: tagAssetsBodySchema,
    response: tagAssetsResultSchema,
    timeout: 'long',
})

/** 向量索引状态路由。 */
export const getVectorIndexStatusRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/vector-index',
    params: albumParamsSchema,
    response: vectorIndexStatusSchema,
})

/** 导出向量索引缓存到相册根。 */
export const exportVectorCacheRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/vector-index/export',
    params: albumParamsSchema,
    response: vectorIndexStatusSchema,
    timeout: 'long',
})

/** 启动相册 AI 索引任务路由：同一相册已有排队或运行中的索引任务时返回既有任务。 */
export const startAlbumIndexRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/index',
    params: albumParamsSchema,
    response: startLongTaskSchema,
})

/** 启动相册分析任务路由：按相册待分析状态补齐缩略图、pHash 与 LQIP。 */
export const startAlbumAnalyzeRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/analyze',
    params: albumParamsSchema,
    response: startAlbumAnalyzeSchema,
})

/** 下载源测试路由：探测官方与镜像的连通性，不做任何自动切换。 */
export const testModelSourceRoute = defineRoute({
    method: 'POST',
    path: '/models/source-test',
    response: modelSourceTestSchema,
})

/** 模型文件下载路由。 */
export const downloadModelRoute = defineRoute({
    method: 'POST',
    path: '/models/:modelId/files/:fileId/download',
    params: modelFileParamsSchema,
    response: startLongTaskSchema,
})

/** 整模型下载路由（下载全部缺失文件）。 */
export const downloadWholeModelRoute = defineRoute({
    method: 'POST',
    path: '/models/:modelId/download',
    params: z.object({ modelId: z.string().min(1) }),
    response: startLongTaskSchema,
})

/** 模型删除路由。 */
export const deleteModelRoute = defineRoute({
    method: 'DELETE',
    path: '/models/:modelId',
    params: z.object({ modelId: z.string().min(1) }),
    response: modelListSchema,
})

/** 缩略图预热路由。 */
export const warmThumbnailsRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/thumbnails/warmup',
    params: albumParamsSchema,
    body: warmThumbnailsBodySchema,
    response: warmThumbnailsResultSchema,
    timeout: 'long',
})

/** 缩略图清理路由。 */
export const purgeThumbnailsRoute = defineTimedRoute({
    method: 'DELETE',
    path: '/albums/:albumId/thumbnails',
    params: albumParamsSchema,
    response: purgeThumbnailsResultSchema,
    timeout: 'long',
})

/** 系统信息路由。 */
export const systemInfoRoute = defineRoute({
    method: 'GET',
    path: '/system/info',
    response: systemInfoSchema,
})

/** 存储与缓存信息路由。 */
export const storageInfoRoute = defineRoute({
    method: 'GET',
    path: '/system/storage',
    response: storageInfoSchema,
})

/** 引擎日志文件列表路由。 */
export const listLogFilesRoute = defineRoute({
    method: 'GET',
    path: '/system/logs',
    response: logFileListSchema,
})

/** 引擎日志文件尾部内容路由。 */
export const readLogFileRoute = defineRoute({
    method: 'GET',
    path: '/system/logs/:name',
    params: z.object({
        /** 日志文件名，只允许引擎日志命名规则内的文件 */
        name: z.string().min(1).max(120),
    }),
    query: z.object({ lines: z.coerce.number().int().min(1).max(2000).optional() }),
    response: logFileContentSchema,
})

/** 清空引擎日志路由。 */
export const clearLogsRoute = defineRoute({
    method: 'POST',
    path: '/system/logs/clear',
    response: clearLogsResultSchema,
})

/** 导出引擎日志路由：打包到数据目录的 exports 下。 */
export const exportLogsRoute = defineRoute({
    method: 'POST',
    path: '/system/logs/export',
    response: exportLogsResultSchema,
})

/** 程序自提供消息路由：可选地写入一条系统消息。 */
export const createSystemMessageRoute = defineRoute({
    method: 'POST',
    path: '/system/messages',
    body: createSystemMessageBodySchema,
    response: systemMessageSchema,
})

/** 系统消息分页路由。 */
export const listSystemMessagesRoute = defineRoute({
    method: 'GET',
    path: '/messages',
    query: systemMessagesQuerySchema,
    response: systemMessagePageSchema,
})

/** 标记系统消息已读路由。 */
export const markMessagesReadRoute = defineRoute({
    method: 'POST',
    path: '/messages/read',
    body: markMessagesReadBodySchema,
    response: markMessagesReadResultSchema,
})

/** 删除系统消息路由。 */
export const deleteSystemMessageRoute = defineRoute({
    method: 'DELETE',
    path: '/messages/:messageId',
    params: z.object({ messageId: z.string().min(1).max(64) }),
    response: z.object({ id: z.string().min(1) }),
})

/** 清理缓存路由。 */
export const clearCacheRoute = defineTimedRoute({
    method: 'DELETE',
    path: '/system/cache',
    body: clearCacheBodySchema,
    response: clearCacheResultSchema,
    timeout: 'long',
})

/** 全局标签路由：支持关键字、排序与游标分页。 */
export const listGlobalTagsRoute = defineRoute({
    method: 'GET',
    path: '/library/tags',
    query: tagQuerySchema,
    response: tagPageSchema,
})

/** 全局标签 ID 路径参数。 */
const globalTagParamsSchema = z.object({ tagId: z.string().min(1) })

/** 创建全局标签路由。 */
export const createGlobalTagRoute = defineRoute({
    method: 'POST',
    path: '/library/tags',
    body: createTagBodySchema,
    response: tagSummarySchema,
})

/** 重命名全局标签路由。 */
export const updateGlobalTagRoute = defineRoute({
    method: 'PATCH',
    path: '/library/tags/:tagId',
    params: globalTagParamsSchema,
    body: updateTagBodySchema,
    response: tagSummarySchema,
})

/** 删除全局标签路由。 */
export const deleteGlobalTagRoute = defineRoute({
    method: 'DELETE',
    path: '/library/tags/:tagId',
    params: globalTagParamsSchema,
    response: z.object({ id: z.string().min(1) }),
})

/** 合并全局标签路由。 */
export const mergeGlobalTagRoute = defineRoute({
    method: 'POST',
    path: '/library/tags/:tagId/merge',
    params: globalTagParamsSchema,
    body: mergeTagBodySchema,
    response: z.object({ count: z.number().int().nonnegative() }),
})

/** 标签导出路由：把全部全局标签写入目标目录下的 JSON 文件。 */
export const exportTagsRoute = defineRoute({
    method: 'POST',
    path: '/library/tags/export',
    body: exportTagsBodySchema,
    response: exportTagsResultSchema,
})

/** 标签导入路由：从 JSON 文件读入全局标签。 */
export const importTagsRoute = defineRoute({
    method: 'POST',
    path: '/library/tags/import',
    body: importTagsBodySchema,
    response: importTagsResultSchema,
})

/** Pixiv 资料库路由。 */
export const listPixivLibraryRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/library',
    query: pageQuerySchema,
    response: pixivIllustPageSchema,
})

/** Pixiv 作品列表路由：按本地作品缓存分页，支持搜索、作者/标签过滤与排序。 */
export const listPixivWorksRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/works',
    query: pixivWorksQuerySchema,
    response: pixivWorkPageSchema,
})

/** Pixiv 作品详情路由：只读本地缓存与关联映射，不联网。 */
export const getPixivWorkRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/works/:illustId',
    params: z.object({ illustId: z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字') }),
    response: pixivWorkDetailSchema,
})

/** Pixiv 作者列表路由：按作品数倒序分页。 */
export const listPixivAuthorsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/authors',
    query: pixivAuthorsQuerySchema,
    response: pixivAuthorPageSchema,
})

/**
 * Pixiv 标签列表路由：按出现次数倒序分页，支持关键词搜索。
 *
 * 代表图按本地图、Pixiv 标签推荐图、占位三级回退，由 coverSource 标明来源。
 */
export const listPixivTagsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/tags',
    query: pixivTagsQuerySchema,
    response: pixivTagPageSchema,
})

/**
 * Pixiv 总览计数路由：返回作品、作者与标签的本地/全部数量。
 *
 * 本地口径为“曾经在本地存在过”，删除了本地资产仍计入；全部口径统计作品缓存整表。
 */
export const getPixivOverviewRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/overview',
    response: pixivOverviewSchema,
})

/**
 * Pixiv 本地数据导出路由：把插件自有表导出为一个未压缩的 .pixdb。
 *
 * 可带用户选择的绝对保存路径；省略时写到数据目录 exports 下。不含图片本体。
 * 写出大库可能耗时数秒，按长耗时路由登记。
 */
export const exportPixivRoute = defineTimedRoute({
    method: 'POST',
    path: '/pixiv/export',
    body: z
        .object({
            /** 用户选择的绝对保存路径，扩展名必须是 .pixdb */
            targetPath: z.string().min(1).max(4096).optional(),
        })
        .default({}),
    response: pixivExportResultSchema,
    timeout: 'long',
})

/**
 * Pixiv 本地数据导入路由：把 .pixdb 合并进当前库。
 *
 * 导入前自动备份 app.db；旧 .pxp 与未知版本明确拒绝，不做兼容。
 */
export const importPixivRoute = defineTimedRoute({
    method: 'POST',
    path: '/pixiv/import',
    body: z.object({
        /** 用户选择的 .pixdb 绝对路径 */
        path: z.string().min(1).max(4096),
    }),
    response: pixivImportResultSchema,
    timeout: 'long',
})

/** Pixiv 资料库同步路由。 */
export const syncPixivLibraryRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/library/sync',
    response: startLongTaskSchema,
})

/**
 * Pixiv 图片代理路由：按用途落对应缓存分区并返回签名地址。
 *
 * 请求带 usage 与 refresh，结果带 cacheKey、cached 与 bytes，渲染层据此画进度环；
 * 读取仍走 pxcache:// 签名协议，不另外开放按键读取的接口。
 */
export const proxyPixivImageRoute = defineTimedRoute({
    method: 'POST',
    path: '/pixiv/image',
    body: pixivImageBodySchema,
    response: pixivImageResultSchema,
    // 原图经代理可达一分钟以上，不能用 30 秒的读操作上限。
    timeout: 'long',
})

/** Pixiv 插画详情路由。 */
export const getPixivIllustRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/illust/:illustId',
    params: z.object({ illustId: z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字') }),
    response: pixivIllustDetailSchema,
})

/** Pixiv 收藏写入路由。 */
export const setPixivBookmarkRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/illust/:illustId/bookmark',
    params: z.object({ illustId: z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字') }),
    body: pixivBookmarkBodySchema,
    response: pixivBookmarkResultSchema,
})

/** Pixiv 批量收藏路由：逐件写入，部分失败按项返回。 */
export const setPixivBookmarksRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/bookmarks',
    body: pixivBookmarksBodySchema,
    response: pixivBookmarksResultSchema,
})

/** 当前登录账号资料路由：Pixiv 页右上角信息卡。 */
export const getPixivMeRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/me',
    response: pixivMeSchema,
})

/** Ugoira 元数据路由。 */
export const getUgoiraMetaRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/ugoira/:illustId',
    params: z.object({ illustId: z.string().min(1) }),
    response: ugoiraMetaSchema,
})

/** Ugoira 转换路由。 */
export const convertUgoiraRoute = defineTimedRoute({
    method: 'POST',
    path: '/pixiv/ugoira/:illustId/convert',
    params: z.object({ illustId: z.string().min(1) }),
    response: ugoiraResultSchema,
    timeout: 'long',
})

/**
 * 相册内手动补全缺页原图路由。
 *
 * 同步只同步元数据，缺页原图由用户在这里显式触发，可能耗时数十秒。
 */
export const fillPixivPagesRoute = defineTimedRoute({
    method: 'POST',
    path: '/albums/:albumId/pixiv/fill',
    params: z.object({ albumId: albumIdSchema }),
    body: pixivFillBodySchema,
    response: pixivFillResultSchema,
    timeout: 'long',
})

/**
 * 本地图缺失时的在线补全路由。
 *
 * 只处理被标记为文件缺失的资产，结果进任务中心（返回 taskId）并可显示逐页进度；
 * 与缺页补全的区别是不依赖上游分页地址，且可只取缩略图。只在用户显式触发时联网。
 */
export const restoreMissingPixivRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/pixiv/restore',
    params: z.object({ albumId: albumIdSchema }),
    body: pixivRestoreBodySchema,
    response: z.object({ taskId: z.string().min(1) }),
})

/** Pixiv 作品标签查询路由：上游标签与用户自定义标签合并返回。 */
export const getPixivWorkTagsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/works/:illustId/tags',
    params: z.object({ illustId: z.string().min(1).max(32) }),
    response: pixivWorkTagListSchema,
})

/** Pixiv 作品自定义标签设置路由：整份覆盖，不影响上游标签。 */
export const setPixivWorkTagsRoute = defineRoute({
    method: 'PUT',
    path: '/pixiv/works/:illustId/tags',
    params: z.object({ illustId: z.string().min(1).max(32) }),
    body: setPixivWorkTagsBodySchema,
    response: pixivWorkTagListSchema,
})

/** Pixiv 缓存分区统计路由：供设置-存储显示四个分区的占用。 */
export const readPixivCacheStatsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/cache',
    response: pixivCacheStatsSchema,
})

/**
 * 清理 Pixiv 缓存路由：按勾选的分区整目录删除。
 *
 * 删除后需同步清理索引行，统计与命中才准确；与系统缓存清理同口径，按长耗时路由登记。
 */
export const clearPixivCacheRoute = defineTimedRoute({
    method: 'DELETE',
    path: '/pixiv/cache',
    body: pixivCacheClearBodySchema,
    response: clearCacheResultSchema,
    timeout: 'long',
})

/**
 * Pixiv 作者键路径参数。
 *
 * 数字是上游作者 ID；`name:<昵称>` 是历史数据里缺少 `user_id` 时使用的仅本地键，
 * 该形态下在线作品、资料补全与关注都会被引擎以 BAD_REQUEST 拒绝。
 */
const pixivUserIdParamsSchema = z.object({
    userId: z.string().trim().min(1).max(140),
})

/** Pixiv 标签路径参数。 */
const pixivTagParamsSchema = z.object({
    tag: z.string().trim().min(1).max(120),
})

/**
 * 在线推荐流路由。
 *
 * `kind=recommend` 需要登录（个性化推荐）；`ranking` 与 `new` 免登录。
 */
export const listPixivFeedRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/feed',
    query: pixivFeedQuerySchema,
    response: pixivOnlineWorkPageSchema,
})

/**
 * 在线作品搜索路由。
 *
 * 只读上游、不落库；命中本地资料库的作品会带上 `bookmarked` 标记。
 */
export const searchPixivWorksRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/search',
    query: pixivSearchQuerySchema,
    response: pixivOnlineWorkPageSchema,
})

/**
 * Pixiv 搜索联想路由。
 *
 * 输入中的关键词返回上游候选词；上游失败时前端只显示本地历史，不阻塞搜索。
 */
export const suggestPixivSearchRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/search/suggest',
    query: pixivSearchSuggestQuerySchema,
    response: pixivSearchSuggestSchema,
})

/** Pixiv 热门标签路由：搜索首页展示，避免空搜索没有入口。 */
export const listPixivTrendingTagsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/trending-tags',
    response: pixivTrendingTagsSchema,
})

/** Pixiv 作者详情路由：作者资料 + 本地聚合，不联网。 */
export const getPixivAuthorRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/authors/:userId',
    params: pixivUserIdParamsSchema,
    response: pixivAuthorDetailSchema,
})

/** Pixiv 作者资料补全路由：联网抓取账号页信息并写回本地。 */
export const refreshPixivAuthorRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/authors/:userId/profile',
    params: pixivUserIdParamsSchema,
    body: pixivProfileRefreshBodySchema,
    response: pixivAuthorDetailSchema,
})

/** Pixiv 作者关注状态路由。 */
export const setPixivFollowRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/authors/:userId/follow',
    params: pixivUserIdParamsSchema,
    body: pixivFollowBodySchema,
    response: pixivFollowResultSchema,
})

/** Pixiv 作者在线作品路由：直接读上游作者作品列表。 */
export const listPixivAuthorWorksRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/authors/:userId/works',
    params: pixivUserIdParamsSchema,
    query: pixivOnlineWorksQuerySchema,
    response: pixivOnlineWorkPageSchema,
})

/** Pixiv 标签详情路由：标签原文、译名与本地聚合，不联网。 */
export const getPixivTagRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/tags/:tag',
    params: pixivTagParamsSchema,
    response: pixivTagDetailSchema,
})

/** Pixiv 标签资料补全路由：联网抓取标签译名并写回本地。 */
export const refreshPixivTagRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/tags/:tag/profile',
    params: pixivTagParamsSchema,
    body: pixivProfileRefreshBodySchema,
    response: pixivTagDetailSchema,
})

/** Pixiv 标签在线作品路由：按标签搜索上游最新作品。 */
export const listPixivTagWorksRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/tags/:tag/works',
    params: pixivTagParamsSchema,
    query: pixivOnlineWorksQuerySchema,
    response: pixivOnlineWorkPageSchema,
})

/** Pixiv 作品评论分页路由：只读上游，需要登录。 */
export const listPixivCommentsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/illusts/:illustId/comments',
    params: z.object({ illustId: z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字') }),
    query: pixivOnlineWorksQuerySchema,
    response: pixivCommentPageSchema,
})

/** Pixiv 发表评论路由：顶层评论或回复父评论。 */
export const addPixivCommentRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/illusts/:illustId/comments',
    params: z.object({ illustId: z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字') }),
    body: pixivCommentAddBodySchema,
    response: pixivCommentAddResultSchema,
})

/** Pixiv 评论回复分页路由。 */
export const listPixivCommentRepliesRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/comments/:commentId/replies',
    params: z.object({ commentId: z.string().trim().min(1).max(40) }),
    query: pixivOnlineWorksQuerySchema,
    response: pixivCommentPageSchema,
})

/** Pixiv 推荐画师路由。 */
export const listPixivRecommendedUsersRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/users/recommended',
    query: pixivOnlineWorksQuerySchema,
    response: pixivUserPageSchema,
})

/**
 * Pixiv 相关画师路由。
 *
 * 以某位作者为种子读取上游推荐；作者键必须是数字上游 ID。
 */
export const listPixivRelatedUsersRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/users/related',
    query: z.object({
        userId: z.string().trim().min(1).max(140),
        limit: z.coerce.number().int().min(1).max(60).default(30),
        cursor: z.string().optional(),
    }),
    response: pixivUserPageSchema,
})

/** Pixiv 搜索画师路由。 */
export const searchPixivUsersRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/users/search',
    query: pixivUserSearchQuerySchema,
    response: pixivUserPageSchema,
})

/** Pixiv 特辑路由：官方编辑内容，登录与未登录都可用。 */
export const listPixivSpotlightRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/spotlight',
    query: pixivOnlineWorksQuerySchema,
    response: pixivSpotlightPageSchema,
})

/**
 * Pixiv 特辑文章路由：抓取并解析官方特辑文章。
 *
 * 只接受 pixiv.net 域内文章地址；服务端完成抓取与白名单解析，
 * 渲染层不直接请求网页，失败时由前端回退系统浏览器。
 */
export const getPixivSpotlightArticleRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/spotlight/article',
    query: pixivSpotlightArticleQuerySchema,
    response: pixivSpotlightArticleSchema,
})

/** Pixiv 收藏标签路由：返回当前账号收藏夹里出现过的标签。 */
export const listPixivBookmarkTagsRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/bookmark-tags',
    response: pixivBookmarkTagsSchema,
})

/**
 * Pixiv 相关作品路由：按作品 ID 读取上游同类推荐。
 *
 * 与作者/标签在线列表共用分页语义；需要登录，未登录时引擎返回 UNAUTHORIZED。
 */
export const listPixivRelatedRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/illusts/:illustId/related',
    params: z.object({ illustId: z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字') }),
    query: pixivOnlineWorksQuerySchema,
    response: pixivOnlineWorkPageSchema,
})

/**
 * Pixiv 批量下载路由：按作品 ID 下载原图到相册或文件夹。
 *
 * 相册目标复用页级断点，已成功页在任务重启后直接跳过；完成后按页数与字节校验，
 * 不完整时结果带 partial / partialIllustIds / missingPages。
 * 单次最多 200 个作品，下载与转码都可能耗时，按长耗时路由登记。
 */
export const downloadPixivWorksRoute = defineTimedRoute({
    method: 'POST',
    path: '/pixiv/download',
    body: pixivDownloadBodySchema,
    // 下载进任务中心：请求只返回 taskId，进度与结果在任务中心查看。
    response: startLongTaskSchema,
    timeout: 'long',
})

/** 设置读取路由。 */
export const getSettingsRoute = defineRoute({
    method: 'GET',
    path: '/settings',
    response: settingsSchema,
})

/** 设置更新路由。 */
export const updateSettingsRoute = defineRoute({
    method: 'PATCH',
    path: '/settings',
    body: settingsSchema,
    response: settingsSchema,
})

/** 任务列表路由。 */
export const listTasksRoute = defineRoute({
    method: 'GET',
    path: '/tasks',
    query: pageQuerySchema.extend({
        status: taskStatusSchema.optional(),
        albumId: albumIdSchema.optional(),
    }),
    response: taskPageSchema,
})

/** 任务取消路由。 */
export const cancelTaskRoute = defineRoute({
    method: 'POST',
    path: '/tasks/:taskId/cancel',
    params: z.object({ taskId: z.string().min(1) }),
    response: taskSchema,
})

/** 任务开始或续跑路由。 */
export const startTaskRoute = defineRoute({
    method: 'POST',
    path: '/tasks/:taskId/start',
    params: z.object({ taskId: z.string().min(1) }),
    response: taskSchema,
})

/** 任务暂停路由。 */
export const pauseTaskRoute = defineRoute({
    method: 'POST',
    path: '/tasks/:taskId/pause',
    params: z.object({ taskId: z.string().min(1) }),
    response: taskSchema,
})

/** 任务继续路由。 */
export const resumeTaskRoute = defineRoute({
    method: 'POST',
    path: '/tasks/:taskId/resume',
    params: z.object({ taskId: z.string().min(1) }),
    response: taskSchema,
})

/** 任务删除路由。 */
export const deleteTaskRoute = defineRoute({
    method: 'DELETE',
    path: '/tasks/:taskId',
    params: z.object({ taskId: z.string().min(1) }),
    response: z.object({ removed: z.boolean() }),
})

/** 批量清理任务路由：按 ID 或按终态状态删除任务记录。 */
export const clearTasksRoute = defineRoute({
    method: 'POST',
    path: '/tasks/clear',
    body: clearTasksBodySchema,
    response: clearTasksResultSchema,
})

/** 单任务读取路由。 */
export const getTaskRoute = defineRoute({
    method: 'GET',
    path: '/tasks/:taskId',
    params: z.object({ taskId: z.string().min(1) }),
    response: taskSchema,
})

/** 任务重试路由：按原参数创建并启动新任务。 */
export const retryTaskRoute = defineRoute({
    method: 'POST',
    path: '/tasks/:taskId/retry',
    params: z.object({ taskId: z.string().min(1) }),
    response: taskSchema,
})

/** 相册标签列表路由：与全局标签同一套查询与分页语义。 */
export const listAlbumTagsRoute = defineRoute({
    method: 'GET',
    path: '/albums/:albumId/tags',
    params: z.object({ albumId: albumIdSchema }),
    query: tagQuerySchema,
    response: tagPageSchema,
})

/** 相册内标签路径参数。 */
const albumTagParamsSchema = z.object({
    albumId: albumIdSchema,
    tagId: z.string().min(1),
})

/** 相册内重命名标签路由：只改本相册图片的标签关联。 */
export const updateAlbumTagRoute = defineRoute({
    method: 'PATCH',
    path: '/albums/:albumId/tags/:tagId',
    params: albumTagParamsSchema,
    body: renameAlbumTagBodySchema,
    response: tagSummarySchema,
})

/** 相册内删除标签路由：只解除本相册图片的绑定，全局无引用时再删除标签本身。 */
export const deleteAlbumTagRoute = defineRoute({
    method: 'DELETE',
    path: '/albums/:albumId/tags/:tagId',
    params: albumTagParamsSchema,
    response: z.object({
        id: z.string().min(1),
        removed: z.number().int().nonnegative(),
        deleted: z.boolean(),
    }),
})

/** 模型列表路由。 */
export const listModelsRoute = defineRoute({
    method: 'GET',
    path: '/models',
    response: modelListSchema,
})

/** Pixiv 状态路由。 */
export const getPixivStatusRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/status',
    response: pixivStatusSchema,
})

/** Pixiv 登录路由。 */
export const loginPixivRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/login',
    body: pixivLoginBodySchema,
    response: pixivStatusSchema,
})

/** Pixiv 授权码登录路由（PKCE）。 */
export const loginPixivCodeRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/login/code',
    body: pixivAuthCodeBodySchema,
    response: pixivStatusSchema,
})

/** 当前账号收藏列表。 */
export const listMyBookmarksRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/me/bookmarks',
    query: pixivMeBookmarksQuerySchema,
    response: pixivOnlineWorkPageSchema,
})

/** 当前账号关注列表。 */
export const listPixivFollowingRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/me/following',
    query: pixivUserListQuerySchema,
    response: pixivUserPageSchema,
})

/** 当前账号粉丝列表。 */
export const listPixivFollowersRoute = defineRoute({
    method: 'GET',
    path: '/pixiv/me/followers',
    query: pixivUserListQuerySchema,
    response: pixivUserPageSchema,
})

/** 修改 Pixiv 连接方式路由。 */
export const setPixivConnectionRoute = defineRoute({
    method: 'PATCH',
    path: '/pixiv/connection',
    body: pixivConnectionBodySchema,
    response: pixivStatusSchema,
})

/** Pixiv 连接测试路由。 */
export const testPixivConnectionRoute = defineRoute({
    method: 'POST',
    path: '/pixiv/connection-test',
    body: pixivConnectionBodySchema,
    response: pixivConnectionTestSchema,
})

/** Pixiv 退出登录路由。 */
export const logoutPixivRoute = defineRoute({
    method: 'DELETE',
    path: '/pixiv/session',
    response: pixivStatusSchema,
})

/** Pixiv 同步路由。 */
export const syncPixivRoute = defineRoute({
    method: 'POST',
    path: '/albums/:albumId/pixiv/sync',
    params: albumParamsSchema,
    body: pixivSyncBodySchema,
    response: startLongTaskSchema,
})

/** 回收站清理路由。 */
export const purgeTrashRoute = defineTimedRoute({
    method: 'DELETE',
    path: '/albums/:albumId/trash',
    params: albumParamsSchema,
    body: purgeTrashBodySchema,
    response: purgeTrashResultSchema,
    timeout: 'long',
})

/** 启动导入路由。 */
export const startImportRoute = defineRoute({
    method: 'POST',
    path: '/imports',
    body: startImportBodySchema,
    response: startImportSchema,
})

/** 导入预览路由：扫描源目录并统计新增/重复数量。 */
export const previewImportRoute = defineTimedRoute({
    method: 'POST',
    path: '/imports/preview',
    body: importPreviewBodySchema,
    response: importPreviewSchema,
    timeout: 'long',
})

/** 插件列表路由。 */
export const listPluginsRoute = defineRoute({
    method: 'GET',
    path: '/plugins',
    response: pluginListSchema,
})

/** 插件安装预览路由：解包并读出 manifest，供安装前确认权限。 */
export const previewPluginRoute = defineTimedRoute({
    method: 'POST',
    path: '/plugins/preview',
    body: pluginInstallBodySchema,
    response: pluginPreviewSchema,
    timeout: 'long',
})

/** 安装插件路由：从目录、压缩包或 npm 规格安装。 */
export const installPluginRoute = defineTimedRoute({
    method: 'POST',
    path: '/plugins/install',
    body: pluginInstallBodySchema,
    response: pluginSummarySchema,
    timeout: 'long',
})

/** 启用或禁用插件路由。 */
export const setPluginEnabledRoute = defineRoute({
    method: 'PATCH',
    path: '/plugins/:pluginId',
    params: pluginParamsSchema,
    body: pluginToggleBodySchema,
    response: pluginSummarySchema,
})

/** 卸载插件路由；插件数据默认保留。 */
export const uninstallPluginRoute = defineRoute({
    method: 'DELETE',
    path: '/plugins/:pluginId',
    params: pluginParamsSchema,
    body: pluginUninstallBodySchema,
    response: pluginSummarySchema,
})

/** 读取插件设置表单与当前值。 */
export const getPluginSettingsRoute = defineRoute({
    method: 'GET',
    path: '/plugins/:pluginId/settings',
    params: pluginParamsSchema,
    response: pluginSettingsStateSchema,
})

/** 保存插件设置；值按插件声明的表单校验后写入插件数据目录。 */
export const updatePluginSettingsRoute = defineRoute({
    method: 'PUT',
    path: '/plugins/:pluginId/settings',
    params: pluginParamsSchema,
    body: pluginSettingsUpdateBodySchema,
    response: pluginSettingsStateSchema,
})
