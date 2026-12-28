import type { AppDatabase } from '../data/database'
import type { AlbumSummaryView } from '../kernel-read'
import type { AlbumSortKey } from '../kernel-helpers'
import { findAlbumRecordByPath, listAlbumRecords } from '../data/album/registry'
import { looseRootPath } from '../data/album/loose'

/** 相册列表查询参数（已由路由完成校验与游标解码）。 */
export interface AlbumListQueryParams {
    /** 单页数量 */
    readonly limit: number
    /** 排序键 */
    readonly sort: AlbumSortKey
    /** 是否升序 */
    readonly ascending: boolean
    /** 已解码的相册游标；null 表示第一页 */
    readonly cursor: { readonly value: string | number; readonly id: number } | null
    /** 已归一化的小写名称关键词；空串表示不搜索 */
    readonly search: string
    /**
     * 主线程写代次令牌。
     *
     * 查询 worker 内的摘要缓存无法观察主线程写入；主线程派发任务时附带该令牌，
     * 摘要缓存按令牌精确失效。省略时按本线程代次校验。
     */
    readonly revision?: string
}

/** 相册列表单页结果。 */
export interface AlbumListQueryResult {
    readonly items: AlbumSummaryView[]
    readonly total: number
    readonly nextCursor: string | null
}

/** 相册摘要读取依赖（主线程与查询 worker 共用）。 */
export interface AlbumSummarySource {
    /**
     * 读取单个相册摘要。
     *
     * @param albumId 相册 ID
     * @param revision 主线程写代次令牌（跨线程缓存失效用）
     * @returns 相册摘要
     */
    readonly readAlbumSummary: (albumId: number, revision?: string) => AlbumSummaryView
}

/**
 * 执行相册列表查询：按名称先过滤登记，再计算命中的相册摘要并排序/游标分页。
 *
 * @param database 应用数据库（只读使用）
 * @param source 相册摘要读取器
 * @param params 已解码的查询参数
 * @returns 相册列表页
 */
export function queryAlbumList(
    database: AppDatabase,
    source: AlbumSummarySource,
    params: AlbumListQueryParams,
): AlbumListQueryResult {
    const { limit, sort, ascending, cursor, search, revision } = params
    const pinnedLoose =
        search.length === 0 ? findAlbumRecordByPath(database, looseRootPath) : undefined
    // 先按名称过滤登记再计算摘要：搜索时只重算命中的相册，不为其它的相册白跑聚合查询。
    let summaries = listAlbumRecords(database)
        .filter((record) => record.album_id !== pinnedLoose?.album_id)
        .filter((record) => search.length === 0 || record.name.toLowerCase().includes(search))
        .map((record) => source.readAlbumSummary(record.album_id, revision))
    const sortValueOf = (summary: AlbumSummaryView): number | string => {
        if (sort === 'name') {
            return summary.name.toLowerCase()
        }
        if (sort === 'assets') {
            return summary.assetCount
        }
        if (sort === 'created') {
            return summary.id
        }
        return summary.updatedAt
    }
    summaries.sort((left, right) => {
        const leftValue = sortValueOf(left)
        const rightValue = sortValueOf(right)
        const compared =
            typeof leftValue === 'string' || typeof rightValue === 'string'
                ? String(leftValue).localeCompare(String(rightValue))
                : leftValue - rightValue
        if (compared !== 0) {
            return ascending ? compared : -compared
        }
        return ascending ? left.id - right.id : right.id - left.id
    })
    const total = summaries.length + (pinnedLoose ? 1 : 0)
    if (cursor) {
        summaries = summaries.filter((summary) => {
            const value = sortValueOf(summary)
            const compared =
                typeof value === 'string' || typeof cursor.value === 'string'
                    ? String(value).localeCompare(String(cursor.value))
                    : value - Number(cursor.value)
            return ascending
                ? compared > 0 || (compared === 0 && summary.id > cursor.id)
                : compared < 0 || (compared === 0 && summary.id < cursor.id)
        })
    }
    const page = summaries.slice(0, limit)
    const last = page[page.length - 1]
    const items = page
    if (!cursor && pinnedLoose) {
        const loose = source.readAlbumSummary(pinnedLoose.album_id, revision)
        items.unshift(loose)
    }
    return {
        items,
        total,
        nextCursor:
            summaries.length > limit && last
                ? `${encodeURIComponent(String(sortValueOf(last)))}:${String(last.id)}`
                : null,
    }
}
