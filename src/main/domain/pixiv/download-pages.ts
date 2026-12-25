import type { PixivDownloadPageStatus } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { toUnixSeconds } from '../../data/util/time'

/** 单页断点记录。 */
export interface PixivDownloadPageRecord {
    /** 页序号，0 起 */
    readonly pageIndex: number
    /** 落盘状态 */
    readonly status: PixivDownloadPageStatus
    /** 已落盘字节数；失败时为 0 */
    readonly bytes: number
    /** 最后更新时间（毫秒） */
    readonly updatedAt: number
}

/** 写入单页断点的参数。 */
export interface MarkDownloadPageOptions {
    /** 目标相册 ID；断点按相册隔离，避免跨相册误复用 */
    readonly albumId: string
    /** 作品 ID */
    readonly illustId: string
    /** 页序号，0 起 */
    readonly pageIndex: number
    /** 落盘状态 */
    readonly status: PixivDownloadPageStatus
    /** 成功时为实际字节数；失败时传 0 */
    readonly bytes: number
    /** 当前时间，省略时取系统时间 */
    readonly now?: number
}

/** 页级完整性校验结果。 */
export interface DownloadPageVerification {
    /** 页数与字节是否全部达标 */
    readonly complete: boolean
    /** 缺失或字节为 0 的页数 */
    readonly missingPages: number
    /** 已成功落盘的页数 */
    readonly completedPages: number
    /** 已成功落盘的字节合计 */
    readonly bytes: number
}

/**
 * 读取某件作品在本相册已有的页级断点。
 *
 * 按 (相册, 作品, 页) 取值，跨相册互不干扰；用于批量下载重启后跳过本相册已成功页。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @returns 页序号到断点记录的映射
 */
export function readDownloadPages(
    database: AppDatabase,
    albumId: string,
    illustId: string,
): Map<number, PixivDownloadPageRecord> {
    const rows = database
        .prepare(
            `SELECT page_index, status, bytes, updated_at
             FROM pixiv_download_pages WHERE album_id = ? AND illust_id = ? ORDER BY page_index ASC`,
        )
        .all(albumId, illustId) as unknown as {
        page_index: number
        status: string
        bytes: number
        updated_at: number
    }[]
    const pages = new Map<number, PixivDownloadPageRecord>()
    for (const row of rows) {
        pages.set(row.page_index, {
            pageIndex: row.page_index,
            status: row.status === 'ok' ? 'ok' : 'failed',
            bytes: row.bytes,
            updatedAt: row.updated_at,
        })
    }
    return pages
}

/**
 * 写入单页断点；同一 (作品, 页) 已存在时整行覆盖。
 *
 * 成功页记录实际字节数，失败页写入 0，供下次重试判定。
 *
 * @param database 应用数据库
 * @param options 断点参数
 * @returns 无
 */
export function markDownloadPage(database: AppDatabase, options: MarkDownloadPageOptions): void {
    database
        .prepare(
            `INSERT INTO pixiv_download_pages (album_id, illust_id, page_index, status, bytes, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (album_id, illust_id, page_index) DO UPDATE SET
                 status = excluded.status,
                 bytes = excluded.bytes,
                 updated_at = excluded.updated_at`,
        )
        .run(
            options.albumId,
            options.illustId,
            options.pageIndex,
            options.status,
            Math.max(0, Math.trunc(options.bytes)),
            toUnixSeconds(options.now ?? Date.now()),
        )
}

/**
 * 校验某件作品在本相册的页数与字节是否完整。
 *
 * 完整性口径：0 到 expectedPages - 1 的每一页在本相册都有 status = ok 且 bytes > 0。
 * 记录里多出的旧页不影响结果。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @param expectedPages 期望页数（通常为上游分页地址数量）
 * @returns 完整性校验结果
 */
export function verifyDownloadPages(
    database: AppDatabase,
    albumId: string,
    illustId: string,
    expectedPages: number,
): DownloadPageVerification {
    const pages = readDownloadPages(database, albumId, illustId)
    let missingPages = 0
    let completedPages = 0
    let bytes = 0
    for (let index = 0; index < expectedPages; index += 1) {
        const record = pages.get(index)
        if (record?.status === 'ok' && record.bytes > 0) {
            completedPages += 1
            bytes += record.bytes
            continue
        }
        missingPages += 1
    }
    return {
        complete: expectedPages > 0 && missingPages === 0,
        missingPages,
        completedPages,
        bytes,
    }
}

/**
 * 判断某页是否已成功落盘。
 *
 * 只有 status = ok 且字节数大于 0 才算成功：0 字节的历史记录会触发重新下载。
 *
 * @param pages 页级断点映射
 * @param pageIndex 页序号，0 起
 * @returns 已成功时返回 true
 */
export function isDownloadPageDone(
    pages: ReadonlyMap<number, PixivDownloadPageRecord>,
    pageIndex: number,
): boolean {
    const record = pages.get(pageIndex)
    return record?.status === 'ok' && record.bytes > 0
}
