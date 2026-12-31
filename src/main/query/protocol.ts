import type { AssetGroupPage } from '../domain/groups'
import type { AlbumListQueryParams, AlbumListQueryResult } from '../domain/album-list-query'
import type {
    AlbumAssetsQueryParams,
    AlbumAssetsQueryResult,
    LibraryQueryParams,
    LibraryQueryResult,
} from '../domain/library-query'
import type { TagPage, TagQuery } from '../data/tags/query'
import type {
    PixivAuthorsQuery,
    PixivOverview,
    PixivTagsQuery,
    PixivWorkPage,
    PixivWorksQuery,
} from '../../renderer/contracts'
import type { LocalMatchVersion } from '../domain/pixiv/local-match'
import type { PixivAuthorQueryPage, PixivTagQueryPage } from '../domain/pixiv/works'

/**
 * 查询 worker 任务表。
 *
 * 约定：payload 与结果都必须是可结构化克隆的纯数据；worker 只做只读查询，
 * 不写库、不持有跨任务状态、不直接操作窗口/协议。
 */
export interface QueryTaskMap {
    /** 单册资产分页（筛选/排序/游标下推 SQL） */
    listAssets: { payload: AlbumAssetsQueryParams; result: AlbumAssetsQueryResult }
    /** 全库图库分页 */
    listLibraryAssets: { payload: LibraryQueryParams; result: LibraryQueryResult }
    /** 相册列表（含摘要聚合/排序/游标） */
    listAlbums: { payload: AlbumListQueryParams; result: AlbumListQueryResult }
    /** 标签分页（全局或单册；revision 为主线程写代次令牌，用于跨线程缓存失效） */
    queryTags: { payload: { query: TagQuery; revision?: string }; result: TagPage }
    /** 重复资产分组 */
    duplicateGroups: { payload: { albumId: number }; result: AssetGroupPage }
    /** 相似资产分组 */
    similarGroups: { payload: { albumId: number; maxDistance: number }; result: AssetGroupPage }
    /** Pixiv 本地作品列表 */
    listPixivWorks: {
        payload: { query: PixivWorksQuery; allowR18: boolean; version: LocalMatchVersion }
        result: PixivWorkPage
    }
    /** Pixiv 标签聚合列表（纯数据，媒体地址由调用线程签名） */
    listPixivTags: {
        payload: { query: PixivTagsQuery; version: LocalMatchVersion }
        result: PixivTagQueryPage
    }
    /** Pixiv 作者聚合列表（纯数据，媒体地址由调用线程签名） */
    listPixivAuthors: {
        payload: { query: PixivAuthorsQuery; version: LocalMatchVersion }
        result: PixivAuthorQueryPage
    }
    /** Pixiv 总览计数 */
    readPixivOverview: { payload: { version: LocalMatchVersion }; result: PixivOverview }
}

/** 查询任务类型。 */
export type QueryTaskKind = keyof QueryTaskMap

/** 一条查询任务（判别联合）。 */
export type QueryTask = {
    [K in QueryTaskKind]: { readonly kind: K; readonly payload: QueryTaskMap[K]['payload'] }
}[QueryTaskKind]

/** 查询任务结果（按 kind 收窄）。 */
export type QueryTaskResult<K extends QueryTaskKind> = QueryTaskMap[K]['result']

/** 主线程发往查询 worker 的消息。 */
export type QueryWorkerRequest =
    | { readonly type: 'init'; readonly dataDir: string; readonly mediaSecret: string }
    | { readonly type: 'task'; readonly id: number; readonly task: QueryTask }
    | { readonly type: 'close' }

/** 查询 worker 回传的错误载荷。 */
export interface QueryWorkerError {
    /** 稳定错误码 */
    readonly code: string
    /** 错误说明 */
    readonly message: string
    /** 可选诊断信息 */
    readonly details?: unknown
}

/** 查询 worker 发往主线程的消息。 */
export type QueryWorkerResponse =
    | { readonly type: 'result'; readonly id: number; readonly ok: true; readonly data: unknown }
    | {
          readonly type: 'result'
          readonly id: number
          readonly ok: false
          readonly error: QueryWorkerError
      }
