import type {
    PixivUserPage,
    ClearCacheResult,
    PixivAuthorDetail,
    PixivAuthorPage,
    PixivBookmarkResult,
    PixivBookmarksResult,
    PixivCachePartition,
    PixivCacheStats,
    PixivConnectionMode,
    PixivConnectionTest,
    PixivDownloadBody,
    PixivExportResult,
    PixivFeedKind,
    PixivIllustDetail,
    PixivImageBody,
    PixivImageResult,
    PixivImportResult,
    PixivMe,
    PixivCommentPage,
    PixivOnlineWorkPage,
    PixivOverview,
    PixivRankingMode,
    PixivSpotlightPage,
    PixivSpotlightArticle,
    PixivSearchSort,
    PixivSearchTarget,
    PixivStatus,
    PixivTagDetail,
    PixivTagPage,
    PixivWork,
    PixivWorkDetail,
    PixivWorkPage,
    PixivWorkTagList,
    UgoiraMeta,
    UgoiraResult,
} from '@picturex/contracts'
import {
    clearPixivCacheRoute,
    convertUgoiraRoute,
    downloadPixivWorksRoute,
    exportPixivRoute,
    importPixivRoute,
    getAssetPixivRoute,
    getPixivAuthorRoute,
    getPixivIllustRoute,
    getPixivMeRoute,
    getPixivOverviewRoute,
    getPixivStatusRoute,
    getPixivTagRoute,
    getPixivWorkRoute,
    getPixivWorkTagsRoute,
    getUgoiraMetaRoute,
    listMyBookmarksRoute,
    listPixivAuthorWorksRoute,
    listPixivAuthorsRoute,
    listPixivFeedRoute,
    listPixivFollowersRoute,
    listPixivFollowingRoute,
    listPixivTagWorksRoute,
    listPixivRelatedRoute,
    listPixivTagsRoute,
    listPixivWorksRoute,
    loginPixivCodeRoute,
    loginPixivRoute,
    logoutPixivRoute,
    proxyPixivImageRoute,
    readPixivCacheStatsRoute,
    refreshPixivAuthorRoute,
    refreshPixivTagRoute,
    searchPixivWorksRoute,
    suggestPixivSearchRoute,
    listPixivCommentsRoute,
    addPixivCommentRoute,
    listPixivBookmarkTagsRoute,
    listPixivRelatedUsersRoute,
    searchPixivUsersRoute,
    listPixivRecommendedUsersRoute,
    listPixivSpotlightRoute,
    getPixivSpotlightArticleRoute,
    listPixivTrendingTagsRoute,
    setPixivBookmarkRoute,
    setPixivBookmarksRoute,
    setPixivConnectionRoute,
    setPixivFollowRoute,
    setPixivWorkTagsRoute,
    syncAssetPixivRoute,
    syncPixivLibraryRoute,
    syncPixivRoute,
    testPixivConnectionRoute,
    buildPath,
} from '@picturex/contracts'
import { buildQueryObject } from '@picturex/contracts'
import { createRequest, requestData } from '@picturex/renderer/lib/api/core'

/**
 * 读取 Pixiv 登录状态。
 *
 * @returns Pixiv 状态
 */
export function getPixivStatus(): Promise<PixivStatus> {
    return requestData<PixivStatus>(createRequest('GET', getPixivStatusRoute.path))
}

/**
 * 读取 Pixiv 总览计数。
 *
 * @returns 作品、作者与标签的本地/全部数量
 */
export function getPixivOverview(): Promise<PixivOverview> {
    return requestData<PixivOverview>(createRequest('GET', getPixivOverviewRoute.path))
}

/**
 * 使用刷新令牌登录 Pixiv。
 *
 * @param refreshToken 刷新令牌
 * @param connection 登录使用的连接方式；缺省时沿用设置
 * @returns 登录后的状态
 */
export function loginPixiv(
    refreshToken: string,
    connection?: PixivConnectionMode,
): Promise<PixivStatus> {
    return requestData<PixivStatus>(
        createRequest('POST', loginPixivRoute.path, {
            body: {
                refreshToken,
                ...(connection ? { connection } : {}),
            },
        }),
    )
}

/**
 * 用 OAuth 授权码登录 Pixiv。
 *
 * @param code 授权回调里的 code
 * @param verifier PKCE code_verifier
 * @param connection 登录使用的连接方式；缺省时沿用设置
 * @returns 登录后的状态
 */
export function loginPixivCode(
    code: string,
    verifier: string,
    connection?: PixivConnectionMode,
): Promise<PixivStatus> {
    return requestData<PixivStatus>(
        createRequest('POST', loginPixivCodeRoute.path, {
            body: {
                code,
                verifier,
                ...(connection ? { connection } : {}),
            },
        }),
    )
}

/**
 * 修改 Pixiv 连接方式。
 *
 * @param connection 目标连接方式
 * @returns 更新后的状态
 */
export function setPixivConnection(connection: PixivConnectionMode): Promise<PixivStatus> {
    return requestData<PixivStatus>(
        createRequest('PATCH', setPixivConnectionRoute.path, { body: { connection } }),
    )
}

/**
 * 测试 Pixiv 连接并返回延迟或错误原因。
 *
 * @param connection 待测试的连接方式
 * @returns 连接测试结果
 */
export function testPixivConnection(connection: PixivConnectionMode): Promise<PixivConnectionTest> {
    return requestData<PixivConnectionTest>(
        createRequest('POST', testPixivConnectionRoute.path, { body: { connection } }),
    )
}

/**
 * 退出 Pixiv 登录。
 *
 * @returns 退出后的状态
 */
export function logoutPixiv(): Promise<PixivStatus> {
    return requestData<PixivStatus>(createRequest('DELETE', logoutPixivRoute.path))
}

/**
 * 同步相册中资产的 Pixiv 元数据。
 *
 * 默认只写元数据，不下载任何原图；缺页原图改由相册内「补全缺页原图」手动触发
 * （见 `lib/api/pixiv-fill.ts`）。只有内部工具确实需要顺带补页时才传 true。
 *
 * @param albumId 相册 ID
 * @param options 可选序号、数量上限与是否下载缺失分P
 * @returns 后台同步任务 ID
 */
export function syncPixiv(
    albumId: string,
    options: { seqs?: number[]; limit?: number; downloadMissingPages?: boolean } = {},
): Promise<{ taskId: string }> {
    return requestData<{ taskId: string }>(
        createRequest('POST', buildPath(syncPixivRoute, { albumId: albumId }), {
            body: {
                ...(options.seqs && options.seqs.length > 0 ? { seqs: options.seqs } : {}),
                limit: options.limit ?? 100,
                downloadMissingPages: options.downloadMissingPages ?? false,
            },
        }),
    )
}

/**
 * 同步 Pixiv 收藏资料库到本地库。
 *
 * 只把作品元数据（标题、作者、页数、标签、缩略图）写入本地 `pixiv_illusts`；
 * 页面与作品库一律只读本地数据。
 *
 * @returns 后台同步任务 ID
 */
export function syncPixivLibrary(): Promise<{ taskId: string }> {
    return requestData<{ taskId: string }>(createRequest('POST', syncPixivLibraryRoute.path))
}

/**
 * 读取资产在本地的 Pixiv 作品信息（纯本地，不联网）。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 本地缓存的作品信息；资产未关联作品时为 null
 */
export async function getAssetPixiv(albumId: string, seq: number): Promise<PixivWork | null> {
    const result = await requestData<{ work: PixivWork | null }>(
        createRequest('GET', buildPath(getAssetPixivRoute, { albumId: albumId, seq: String(seq) })),
    )
    return result.work
}

/**
 * 同步单个资产的 Pixiv 作品信息。
 *
 * 本地已有完整数据时引擎直接返回本地结果，不请求上游；refresh 为 true 时强制重拉。
 * 上游失败按引擎错误码抛出，调用方负责错误态与重试。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param refresh 是否强制重新拉取上游详情
 * @returns 同步后的作品信息；资产没有作品号时引擎返回错误
 */
export async function syncAssetPixiv(
    albumId: string,
    seq: number,
    refresh = false,
): Promise<PixivWork | null> {
    const result = await requestData<{ work: PixivWork | null }>(
        createRequest(
            'POST',
            buildPath(syncAssetPixivRoute, { albumId: albumId, seq: String(seq) }),
            {
                body: refresh ? { refresh: true } : {},
            },
        ),
    )
    return result.work
}

/**
 * 读取 Ugoira 元数据。
 *
 * @param illustId 插画 ID
 * @returns Ugoira 元数据
 */
export function getUgoiraMeta(illustId: string): Promise<UgoiraMeta> {
    return requestData<UgoiraMeta>(
        createRequest('GET', buildPath(getUgoiraMetaRoute, { illustId: illustId })),
    )
}

/**
 * 转换 Ugoira 为可播放动画。
 *
 * @param illustId 插画 ID
 * @returns 动画地址与帧数
 */
export function convertUgoira(illustId: string): Promise<UgoiraResult> {
    return requestData<UgoiraResult>(
        createRequest('POST', buildPath(convertUgoiraRoute, { illustId: illustId })),
    )
}

/** 在线作品分页参数：上游偏移游标与单批数量。 */
export interface PixivOnlineOptions {
    /** 单批数量，契约上限 60 */
    limit?: number
    /** 上游 offset 游标 */
    cursor?: string
}

/** 作品库排序字段：最近抓取、标题、页数。 */
export type PixivWorkSort = 'updated' | 'title' | 'pages'

/** 作品库查询参数；空值不写进查询串，交给引擎走默认行为。 */
export interface ListPixivWorksOptions {
    /** 单页数量，契约上限 200 */
    limit?: number
    /** keyset 游标 */
    cursor?: string
    /** 关键词，匹配标题与作者名 */
    search?: string
    /** 作者用户 ID 精确筛选 */
    authorId?: string
    /** 原文标签精确筛选 */
    tag?: string
    /** 系列 ID 精确筛选（本地 series_id） */
    seriesId?: string
    /** 排序字段 */
    sort?: PixivWorkSort
    /** 排序方向 */
    direction?: 'asc' | 'desc'
    /** 绝对偏移；滚动条跳转时使用 */
    offset?: number
    /** 只保留本地存在过的作品（含已删除） */
    localOnly?: boolean
}

/**
 * 读取本地 Pixiv 作品分页。
 *
 * 只读本地数据，不访问网络：未登录时同样可以浏览已同步与已下载的内容。
 *
 * @param options 游标、关键词、作者、标签、排序与单页数量
 * @returns 作品分页
 */
export function listPixivWorks(options: ListPixivWorksOptions = {}): Promise<PixivWorkPage> {
    const query = buildQueryObject({
        limit: options.limit ?? 60,
        cursor: options.cursor,
        search: options.search,
        authorId: options.authorId,
        tag: options.tag,
        seriesId: options.seriesId,
        sort: options.sort,
        direction: options.direction,
        offset: options.offset,
        // false 不写进查询串：查询层把非空值按真值处理。
        localOnly: options.localOnly === true ? true : undefined,
    })
    return requestData<PixivWorkPage>(createRequest('GET', listPixivWorksRoute.path, { query }))
}

/**
 * 读取当前账号的收藏列表（公开或非公开）。
 *
 * @param options 可见性、游标与数量
 * @returns 在线作品分页
 */
export function listMyPixivBookmarks(options: {
    restrict: 'public' | 'private'
    /** 收藏标签筛选；省略表示全部 */
    tag?: string
    cursor?: string
    limit?: number
}): Promise<PixivOnlineWorkPage> {
    return requestData<PixivOnlineWorkPage>(
        createRequest('GET', listMyBookmarksRoute.path, {
            query: {
                restrict: options.restrict,
                ...(options.tag ? { tag: options.tag } : {}),
                ...(options.cursor ? { cursor: options.cursor } : {}),
                ...(options.limit ? { limit: String(options.limit) } : {}),
            },
        }),
    )
}

/**
 * 读取当前账号的收藏标签，用于收藏页签的筛选条。
 *
 * @returns 标签名与收藏数
 */
export function listPixivBookmarkTags(): Promise<{ items: { name: string; count: number }[] }> {
    return requestData<{ items: { name: string; count: number }[] }>(
        createRequest('GET', listPixivBookmarkTagsRoute.path),
    )
}

/**
 * 读取当前账号的关注列表。
 *
 * @param options 游标与数量
 * @returns 用户分页
 */
export function listPixivFollowing(
    options: {
        cursor?: string
        limit?: number
    } = {},
): Promise<PixivUserPage> {
    return requestData<PixivUserPage>(
        createRequest('GET', listPixivFollowingRoute.path, {
            query: {
                ...(options.cursor ? { cursor: options.cursor } : {}),
                ...(options.limit ? { limit: String(options.limit) } : {}),
            },
        }),
    )
}

/**
 * 读取当前账号的粉丝列表。
 *
 * @param options 游标与数量
 * @returns 用户分页
 */
export function listPixivFollowers(
    options: {
        cursor?: string
        limit?: number
    } = {},
): Promise<PixivUserPage> {
    return requestData<PixivUserPage>(
        createRequest('GET', listPixivFollowersRoute.path, {
            query: {
                ...(options.cursor ? { cursor: options.cursor } : {}),
                ...(options.limit ? { limit: String(options.limit) } : {}),
            },
        }),
    )
}

/**
 * 读取单件本地 Pixiv 作品详情。
 *
 * @param illustId 作品号
 * @returns 作品详情，含每一页的本地落点
 */
export function getPixivWork(illustId: string): Promise<PixivWorkDetail> {
    return requestData<PixivWorkDetail>(
        createRequest('GET', buildPath(getPixivWorkRoute, { illustId: illustId })),
    )
}

/**
 * 读取本地 Pixiv 作者聚合分页。
 *
 * @param options 游标与单页数量
 * @returns 作者分页
 */
export function listPixivAuthors(
    options: { cursor?: string; limit?: number; offset?: number } = {},
): Promise<PixivAuthorPage> {
    const query = buildQueryObject({
        limit: options.limit ?? 60,
        cursor: options.cursor,
        offset: options.offset,
    })
    return requestData<PixivAuthorPage>(createRequest('GET', listPixivAuthorsRoute.path, { query }))
}

/**
 * 读取本地 Pixiv 标签聚合分页。
 *
 * @param options 游标、关键词与单页数量
 * @returns 标签分页
 */
export function listPixivTags(
    options: { cursor?: string; limit?: number; search?: string; offset?: number } = {},
): Promise<PixivTagPage> {
    const query = buildQueryObject({
        limit: options.limit ?? 60,
        cursor: options.cursor,
        search: options.search,
        offset: options.offset,
    })
    return requestData<PixivTagPage>(createRequest('GET', listPixivTagsRoute.path, { query }))
}

/**
 * 导出本地 Pixiv 数据为 .pixdb。
 *
 * @param targetPath 用户选择的绝对保存路径；省略时写到数据目录 exports 下
 * @returns 导出文件路径与作品、作者、标签、字节数统计
 */
export function exportPixivData(targetPath?: string): Promise<PixivExportResult> {
    return requestData<PixivExportResult>(
        createRequest('POST', exportPixivRoute.path, {
            body: targetPath === undefined ? {} : { targetPath },
        }),
    )
}

/**
 * 导入 .pixdb 本地数据。
 *
 * @param path 用户选择的 .pixdb 绝对路径
 * @returns 导入文件路径、自动备份路径与导入后各表计数
 */
export function importPixivData(path: string): Promise<PixivImportResult> {
    return requestData<PixivImportResult>(
        createRequest('POST', importPixivRoute.path, { body: { path } }),
    )
}

/**
 * 请求引擎把一张上游图片落进对应缓存分区，并返回完整代理结果。
 *
 * 与 `proxyPixivImage` 的区别是多返回缓存键、是否命中与落盘字节数，
 * 进度环据此区分「命中本地」与「刚下载」。
 *
 * @param body 原始地址、缓存分区与是否强制重取
 * @returns 签名地址、缓存键、命中标记与字节数
 * @throws {EngineRequestError} 地址不在白名单或下载失败时抛出
 */
export function cachePixivImage(body: PixivImageBody): Promise<PixivImageResult> {
    return requestData<PixivImageResult>(
        createRequest('POST', proxyPixivImageRoute.path, { body: { ...body } }),
    )
}

/**
 * 读取 Pixiv 四个缓存分区的占用与文件数。
 *
 * 纯本地统计，不联网；结果供设置-存储展示分区明细与合计。
 *
 * @returns 分区字节、文件数、合计与统计时间
 */
export function getPixivCacheStats(): Promise<PixivCacheStats> {
    return requestData<PixivCacheStats>(createRequest('GET', readPixivCacheStatsRoute.path))
}

/**
 * 按分区清理 Pixiv 缓存。
 *
 * 引擎整目录删除并同步清掉索引行；清理后需重新调用 `getPixivCacheStats` 刷新统计。
 *
 * @param partitions 需要清理的分区，至少一项
 * @returns 回收字节数与条目数
 */
export function clearPixivCache(partitions: PixivCachePartition[]): Promise<ClearCacheResult> {
    return requestData<ClearCacheResult>(
        createRequest('DELETE', clearPixivCacheRoute.path, { body: { partitions } }),
    )
}

/**
 * 读取作品标签：上游标签在前，用户自定义标签在后。
 *
 * 纯本地读取，不联网；详情缺失时只有自定义标签。
 *
 * @param illustId 作品号
 * @returns 标签列表
 */
export function getPixivWorkTags(illustId: string): Promise<PixivWorkTagList> {
    return requestData<PixivWorkTagList>(
        createRequest('GET', buildPath(getPixivWorkTagsRoute, { illustId: illustId })),
    )
}

/**
 * 整份覆盖作品的自定义标签。
 *
 * 只影响自定义标签，上游标签保持不变；传空数组即清空。
 *
 * @param illustId 作品号
 * @param tags 自定义标签原文
 * @returns 写入后的完整标签列表
 */
export function setPixivWorkTags(illustId: string, tags: string[]): Promise<PixivWorkTagList> {
    return requestData<PixivWorkTagList>(
        createRequest('PUT', buildPath(setPixivWorkTagsRoute, { illustId: illustId }), {
            body: { tags },
        }),
    )
}

/**
 * 读取作品在线详情（原图地址与收藏状态），会请求上游。
 *
 * @param illustId 作品号
 * @returns 作品在线详情
 */
export function getPixivIllust(illustId: string): Promise<PixivIllustDetail> {
    return requestData<PixivIllustDetail>(
        createRequest('GET', buildPath(getPixivIllustRoute, { illustId: illustId })),
    )
}

/**
 * 读取在线推荐流分页。
 *
 * `kind=recommend` 是登录后的个性化推荐，未登录时引擎返回未登录错误；
 * `ranking` 与 `new` 免登录。错误原样抛给调用方，由界面决定是否给登录引导。
 *
 * @param kind 流来源：推荐、热门或最新
 * @param options 上游偏移游标与单批数量
 * @returns 在线作品分页
 */
export function listPixivFeed(
    kind: PixivFeedKind,
    options: PixivOnlineOptions & { mode?: PixivRankingMode; date?: string } = {},
): Promise<PixivOnlineWorkPage> {
    const query = buildQueryObject({
        kind,
        mode: options.mode ?? 'day',
        limit: options.limit ?? 30,
        cursor: options.cursor,
        date: options.date,
    })
    return requestData<PixivOnlineWorkPage>(
        createRequest('GET', listPixivFeedRoute.path, { query }),
    )
}

export type { PixivSearchSort, PixivSearchTarget } from '@picturex/contracts'

/** 在线搜索参数。 */
export interface SearchPixivWorksOptions {
    /** 关键词 */
    word: string
    /** 排序方式，缺省按新到旧 */
    sort?: PixivSearchSort
    /** 搜索对象，缺省部分匹配标签 */
    target?: PixivSearchTarget
    /** 单批数量，契约上限 60 */
    limit?: number
    /** 上游分页游标 */
    cursor?: string
}

/**
 * 搜索 Pixiv 在线作品。
 *
 * 排序取 `new`（新到旧）、`popular`（热门）或 `related`（相关度）；
 * 结果按上游游标翻页，错误原样抛给调用方，由界面决定是否给登录引导。
 *
 * @param options 关键词、排序、单批数量与游标
 * @returns 在线作品分页
 */
export function searchPixivWorks(options: SearchPixivWorksOptions): Promise<PixivOnlineWorkPage> {
    const query = buildQueryObject({
        // 搜索词前后空白没有语义，先裁掉再发，避免上游按带空格的字面量搜索。
        word: options.word.trim(),
        sort: options.sort ?? 'new',
        target: options.target ?? 'tags',
        limit: options.limit ?? 30,
        cursor: options.cursor,
    })
    return requestData<PixivOnlineWorkPage>(
        createRequest('GET', searchPixivWorksRoute.path, { query }),
    )
}

/**
 * 读取搜索联想词。
 *
 * @param word 输入中的关键词
 * @returns 候选词列表
 */
export function suggestPixivSearch(word: string): Promise<{ words: string[] }> {
    return requestData<{ words: string[] }>(
        createRequest('GET', suggestPixivSearchRoute.path, {
            query: buildQueryObject({ word: word.trim() }),
        }),
    )
}

/**
 * 读取插画热门标签。
 *
 * @returns 标签原文与译名
 */
export function listPixivTrendingTags(): Promise<{
    items: { tag: string; translatedName: string }[]
}> {
    return requestData<{ items: { tag: string; translatedName: string }[] }>(
        createRequest('GET', listPixivTrendingTagsRoute.path),
    )
}

/**
 * 写入或取消作品收藏。
 *
 * 收藏可见性统一由设置项 `pixivBookmarkRestrict` 决定（引擎以设置为准），
 * 这里不再传 `restrict`，避免界面与设置两处口径打架。
 *
 * @param illustId 作品号
 * @param bookmarked 目标收藏状态
 * @returns 写入后的收藏状态
 */
export function setPixivBookmark(
    illustId: string,
    bookmarked: boolean,
): Promise<PixivBookmarkResult> {
    return requestData<PixivBookmarkResult>(
        createRequest('POST', buildPath(setPixivBookmarkRoute, { illustId: illustId }), {
            body: { bookmarked },
        }),
    )
}

/**
 * 批量写入作品收藏。
 *
 * 单件失败不会整批回滚，调用方按返回的 `failed` 只提示失败项。
 *
 * @param illustIds 作品号列表，单次上限 50
 * @param bookmarked 目标收藏状态
 * @returns 成功作品号与失败明细
 */
export function setPixivBookmarks(
    illustIds: string[],
    bookmarked: boolean,
): Promise<PixivBookmarksResult> {
    return requestData<PixivBookmarksResult>(
        createRequest('POST', setPixivBookmarksRoute.path, { body: { illustIds, bookmarked } }),
    )
}

/** 账号资料缓存：60 秒内重复进入 Pixiv 页不再请求上游。 */
let meCache: { at: number; value: PixivMe } | null = null

/**
 * 读取当前登录账号资料，用于 Pixiv 页右上角信息卡。
 *
 * @param force 是否强制跳过缓存
 * @returns 账号昵称、账号、头像与公开作品数
 */
export async function getPixivMe(force = false): Promise<PixivMe> {
    if (!force && meCache && Date.now() - meCache.at < 60_000) {
        return meCache.value
    }
    const value = await requestData<PixivMe>(createRequest('GET', getPixivMeRoute.path))
    meCache = { at: Date.now(), value }
    return value
}

/**
 * 读取作者资料与本地聚合统计。
 *
 * @param userId 作者用户 ID
 * @returns 作者详情
 */
export function getPixivAuthor(userId: string): Promise<PixivAuthorDetail> {
    return requestData<PixivAuthorDetail>(
        createRequest('GET', buildPath(getPixivAuthorRoute, { userId: userId })),
    )
}

/**
 * 补全作者资料（头像、账号、简介、公开作品数）。
 *
 * @param userId 作者用户 ID
 * @param refresh 为 true 时忽略本地新鲜度强制重抓
 * @returns 补全后的作者详情
 */
export function refreshPixivAuthorProfile(
    userId: string,
    refresh = true,
): Promise<PixivAuthorDetail> {
    return requestData<PixivAuthorDetail>(
        createRequest('POST', buildPath(refreshPixivAuthorRoute, { userId: userId }), {
            body: { refresh },
        }),
    )
}

/**
 * 设置作者关注状态。
 *
 * @param userId 作者用户 ID
 * @param following 目标关注状态
 * @returns 写入后的关注状态
 */
export function setPixivFollowing(
    userId: string,
    following: boolean,
): Promise<{ following: boolean }> {
    return requestData<{ following: boolean }>(
        createRequest('POST', buildPath(setPixivFollowRoute, { userId: userId }), {
            body: { following },
        }),
    )
}

/**
 * 读取作者在线作品分页。
 *
 * @param userId 作者用户 ID
 * @param options 上游偏移游标与单批数量
 * @returns 在线作品分页
 */
export function listPixivAuthorOnlineWorks(
    userId: string,
    options: PixivOnlineOptions = {},
): Promise<PixivOnlineWorkPage> {
    const query = buildQueryObject({ limit: options.limit ?? 30, cursor: options.cursor })
    return requestData<PixivOnlineWorkPage>(
        createRequest('GET', buildPath(listPixivAuthorWorksRoute, { userId: userId }), { query }),
    )
}

/**
 * 读取标签资料与本地聚合统计。
 *
 * @param tag 标签原文
 * @returns 标签详情
 */
export function getPixivTag(tag: string): Promise<PixivTagDetail> {
    return requestData<PixivTagDetail>(
        createRequest('GET', buildPath(getPixivTagRoute, { tag: tag })),
    )
}

/**
 * 补全标签资料（译名等）。
 *
 * @param tag 标签原文
 * @param refresh 为 true 时忽略本地新鲜度强制重抓
 * @returns 补全后的标签详情
 */
export function refreshPixivTagProfile(tag: string, refresh = true): Promise<PixivTagDetail> {
    return requestData<PixivTagDetail>(
        createRequest('POST', buildPath(refreshPixivTagRoute, { tag: tag }), {
            body: { refresh },
        }),
    )
}

/**
 * 读取标签在线作品分页。
 *
 * @param tag 标签原文
 * @param options 上游偏移游标与单批数量
 * @returns 在线作品分页
 */
export function listPixivTagOnlineWorks(
    tag: string,
    options: PixivOnlineOptions = {},
): Promise<PixivOnlineWorkPage> {
    const query = buildQueryObject({ limit: options.limit ?? 30, cursor: options.cursor })
    return requestData<PixivOnlineWorkPage>(
        createRequest('GET', buildPath(listPixivTagWorksRoute, { tag: tag }), { query }),
    )
}

/**
 * 读取与指定作品相关的插画分页。
 *
 * 相关作品由上游推荐，需要登录；未登录时错误原样抛给调用方。
 *
 * @param illustId 作品号
 * @param options 上游偏移游标与单批数量
 * @returns 在线作品分页
 */
export function listPixivRelated(
    illustId: string,
    options: PixivOnlineOptions = {},
): Promise<PixivOnlineWorkPage> {
    const query = buildQueryObject({ limit: options.limit ?? 30, cursor: options.cursor })
    return requestData<PixivOnlineWorkPage>(
        createRequest('GET', buildPath(listPixivRelatedRoute, { illustId }), { query }),
    )
}

/**
 * 批量下载作品到相册或文件夹。
 *
 * @param body 作品号列表、目标位置与两个开关
 * @returns 任务 ID
 */
export function downloadPixivWorks(body: PixivDownloadBody): Promise<{ taskId: string }> {
    return requestData<{ taskId: string }>(
        createRequest('POST', downloadPixivWorksRoute.path, { body: { ...body } }),
    )
}

/**
 * 读取作品评论分页。
 *
 * @param illustId 作品号
 * @param options 上游偏移游标与单批数量
 * @returns 评论分页
 */
export function listPixivComments(
    illustId: string,
    options: PixivOnlineOptions = {},
): Promise<PixivCommentPage> {
    const query = buildQueryObject({ limit: options.limit ?? 20, cursor: options.cursor })
    return requestData<PixivCommentPage>(
        createRequest('GET', buildPath(listPixivCommentsRoute, { illustId }), { query }),
    )
}

/**
 * 发表评论或回复。
 *
 * @param illustId 作品号
 * @param comment 评论正文
 * @param parentCommentId 回复的父评论号；顶层评论省略
 * @returns 新评论 ID 与时间
 */
export function addPixivComment(
    illustId: string,
    comment: string,
    parentCommentId?: string,
): Promise<{ id: string; created: string }> {
    return requestData<{ id: string; created: string }>(
        createRequest('POST', buildPath(addPixivCommentRoute, { illustId }), {
            body: {
                comment,
                ...(parentCommentId === undefined ? {} : { parentCommentId }),
            },
        }),
    )
}

/**
 * 读取推荐画师分页。
 *
 * @param options 上游偏移游标与单批数量
 * @returns 用户分页
 */
export function listPixivRecommendedUsers(
    options: PixivOnlineOptions = {},
): Promise<PixivUserPage> {
    const query = buildQueryObject({ limit: options.limit ?? 20, cursor: options.cursor })
    return requestData<PixivUserPage>(
        createRequest('GET', listPixivRecommendedUsersRoute.path, { query }),
    )
}

/**
 * 读取官方特辑分页。
 *
 * @param options 上游偏移游标与单批数量
 * @returns 特辑分页
 */
export function listPixivSpotlight(options: PixivOnlineOptions = {}): Promise<PixivSpotlightPage> {
    const query = buildQueryObject({ limit: options.limit ?? 12, cursor: options.cursor })
    return requestData<PixivSpotlightPage>(
        createRequest('GET', listPixivSpotlightRoute.path, { query }),
    )
}

/**
 * 读取并解析官方特辑文章。
 *
 * 服务端完成域校验、抓取与白名单解析，渲染层只接收结构化内容块。
 *
 * @param url 特辑文章地址，必须是 pixiv.net 域内 URL
 * @returns 文章标题与内容块
 */
export function getPixivSpotlightArticle(url: string): Promise<PixivSpotlightArticle> {
    const query = buildQueryObject({ url })
    return requestData<PixivSpotlightArticle>(
        createRequest('GET', getPixivSpotlightArticleRoute.path, { query }),
    )
}

/**
 * 读取相关画师分页。
 *
 * @param userId 种子画师 ID
 * @param options 上游偏移游标与单批数量
 * @returns 用户分页
 */
export function listPixivRelatedUsers(
    userId: string,
    options: PixivOnlineOptions = {},
): Promise<PixivUserPage> {
    const query = buildQueryObject({
        userId,
        limit: options.limit ?? 20,
        cursor: options.cursor,
    })
    return requestData<PixivUserPage>(
        createRequest('GET', listPixivRelatedUsersRoute.path, { query }),
    )
}

/**
 * 搜索画师分页。
 *
 * @param word 搜索词
 * @param options 上游偏移游标与单批数量
 * @returns 用户分页
 */
export function searchPixivUsers(
    word: string,
    options: PixivOnlineOptions = {},
): Promise<PixivUserPage> {
    const query = buildQueryObject({
        word: word.trim(),
        limit: options.limit ?? 20,
        cursor: options.cursor,
    })
    return requestData<PixivUserPage>(createRequest('GET', searchPixivUsersRoute.path, { query }))
}
