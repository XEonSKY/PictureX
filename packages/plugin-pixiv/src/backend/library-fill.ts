import type { AppDatabase } from '@picturex/core/db'
import { downloadPixivWorks, type PixivDownloadClient, type PixivDownloadLogger } from './download'

/**
 * 判断取消信号是否已触发。
 *
 * 包成函数而不是直接比较：长循环里 TypeScript 会把 aborted 收窄成 false，
 * 而它实际可能在 await 期间被置位。
 *
 * @param signal 取消信号
 * @returns 已取消时返回 true
 */
function isAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true
}

/** 单批下载的作品数：批量小一些，任务中心才能持续看到进度，取消也更快生效。 */
const FILL_BATCH_SIZE = 4

/** 候选查询的窗口倍数：本轮已尝试过、但仍然是「无本地副本」的行会被排除，窗口要比一批更宽。 */
const FILL_SCAN_FACTOR = 4

/** 连续失败的作品数上限：上游故障时收尾，避免把配额烧在同一批坏数据上。 */
const FILL_MAX_CONSECUTIVE_FAILURES = 8

/**
 * 待补齐作品的筛选条件。
 *
 * 只挑「有元数据、但本地一个副本都没有」的作品：`has_local_ever = 0` 表示它从未落过盘，
 * 上游已删除（`status = 'missing'`）的作品跳过，避免每轮都去请求必然 404 的作品。
 * 与 `pixiv_links` 的 `EXISTS` 判定保证已经下载过（哪怕链接指向别的相册）的作品不会被重复下载。
 */
const MISSING_WORKS_CONDITION = `
    work.has_local_ever = 0
    AND COALESCE(work.status, '') <> 'missing'
    AND NOT EXISTS (
        SELECT 1
        FROM pixiv_links AS link
        JOIN assets AS asset
          ON asset.album_id = link.album_id
         AND asset.seq = link.asset_seq
         AND asset.deleted_at IS NULL
        WHERE link.album_id = ? AND link.illust_id = work.id
    )`

/** 资料库补齐选项。 */
export interface PixivLibraryFillOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，用于落临时文件 */
    readonly dataDir: string
    /** 目标相册 ID：补齐的作品都下载到这里 */
    readonly albumId: string
    /** Pixiv 客户端 */
    readonly client: PixivDownloadClient
    /** 动图是否转成 GIF 落盘 */
    readonly ugoiraToGif: boolean
    /** 下载成功后是否顺手公开收藏；由调用方按设置决定 */
    readonly bookmarkAfter: boolean
    /** 本机设备 ID */
    readonly deviceId?: string
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 暂停等待：任务暂停时挂起，恢复后继续 */
    readonly waitIfPaused?: () => Promise<void>
    /** 日志，省略时不输出 */
    readonly logger?: PixivDownloadLogger
    /**
     * 进度回调。
     *
     * @param done 本轮已处理的作品数（成功与失败都算）
     * @param total 本轮开始时统计出的待补齐作品数
     * @param current 当前作品 ID
     */
    readonly onProgress?: (done: number, total: number, current?: string) => void
    /** 注入时钟，便于测试 */
    readonly now?: () => number
    /** 注入下载实现，便于测试；省略时下载真实原图 */
    readonly download?: typeof downloadPixivWorks
}

/** 资料库补齐结果。 */
export interface PixivLibraryFillResult {
    /** 成功落盘的作品数 */
    readonly works: number
    /** 落盘的图片页数 */
    readonly pages: number
    /** 下载失败的作品数 */
    readonly failed: number
    /** 本轮结束时仍未本地存在的作品数；0 表示资料库已与本地完全一致 */
    readonly remaining: number
}

/**
 * 统计工作库里还没有本地副本的作品数。
 *
 * @param database 应用数据库
 * @param albumId 目标相册 ID
 * @returns 待补齐作品数
 */
export function countMissingLibraryWorks(database: AppDatabase, albumId: string): number {
    const row = database
        .prepare(
            `SELECT COUNT(*) AS total
             FROM pixiv_illusts AS work
             WHERE ${MISSING_WORKS_CONDITION}`,
        )
        .get(albumId) as { total: number } | undefined
    return row?.total ?? 0
}

/**
 * 按最近更新倒序取一批待补齐作品的 ID。
 *
 * @param database 应用数据库
 * @param albumId 目标相册 ID
 * @param limit 最多返回的条数
 * @returns 作品 ID 列表
 */
function listMissingLibraryWorkIds(
    database: AppDatabase,
    albumId: string,
    limit: number,
): string[] {
    const rows = database
        .prepare(
            `SELECT work.id AS id
             FROM pixiv_illusts AS work
             WHERE ${MISSING_WORKS_CONDITION}
             ORDER BY work.updated_at DESC, work.id DESC
             LIMIT ?`,
        )
        .all(albumId, Math.max(1, Math.trunc(limit))) as unknown as { id: string }[]
    return rows.map((row) => row.id)
}

/**
 * 把资料库里「只有元数据、没有本地副本」的作品下载进相册。
 *
 * 收藏同步只写作品缓存，数量要涨必须真正把原图落进相册：这里按批取待补齐的作品，
 * 逐批调用 {@link downloadPixivWorks}，每批结束回报一次进度。已尝试过但下载失败的作品
 * 会被排除在后续批次之外，连续失败达到 {@link FILL_MAX_CONSECUTIVE_FAILURES} 时收尾，
 * 剩余部分留给下一轮同步继续，不会因为上游抖动把整轮拖成死循环。
 *
 * @param options 补齐选项
 * @returns 补齐统计与仍未本地存在的作品数
 * @throws {AppError} 目标相册不可写时抛出
 */
export async function fillMissingLibraryWorks(
    options: PixivLibraryFillOptions,
): Promise<PixivLibraryFillResult> {
    const download = options.download ?? downloadPixivWorks
    const batchSize = FILL_BATCH_SIZE
    const scanLimit = batchSize * FILL_SCAN_FACTOR
    const total = countMissingLibraryWorks(options.database, options.albumId)
    let works = 0
    let pages = 0
    let failed = 0
    let done = 0
    let consecutiveFailed = 0
    /** 本轮已经请求过的作品：失败的作品仍然是候选，必须排除在这里，否则会反复重试同一条。 */
    const attempted = new Set<string>()
    options.onProgress?.(done, total)
    for (;;) {
        if (isAborted(options.signal)) {
            break
        }
        await options.waitIfPaused?.()
        const candidates = listMissingLibraryWorkIds(options.database, options.albumId, scanLimit)
        const batch = candidates.filter((id) => !attempted.has(id)).slice(0, batchSize)
        if (batch.length === 0) {
            break
        }
        for (const id of batch) {
            attempted.add(id)
        }
        options.onProgress?.(done, total, batch[0])
        const result = await download({
            database: options.database,
            dataDir: options.dataDir,
            client: options.client,
            illustIds: batch,
            target: { kind: 'album', albumId: options.albumId },
            ugoiraToGif: options.ugoiraToGif,
            bookmarkAfter: options.bookmarkAfter,
            ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }),
            ...(options.logger === undefined ? {} : { logger: options.logger }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.waitIfPaused === undefined ? {} : { waitIfPaused: options.waitIfPaused }),
            ...(options.now === undefined ? {} : { now: options.now }),
        })
        works += result.works
        pages += result.pages
        failed += result.failed
        done += batch.length
        options.onProgress?.(done, total)
        consecutiveFailed = result.works > 0 ? 0 : consecutiveFailed + batch.length
        if (consecutiveFailed >= FILL_MAX_CONSECUTIVE_FAILURES) {
            options.logger?.warn('Pixiv 补齐本地作品连续失败，本轮先收尾', {
                consecutiveFailed,
                failed,
            })
            break
        }
        if (isAborted(options.signal)) {
            break
        }
    }
    return {
        works,
        pages,
        failed,
        remaining: countMissingLibraryWorks(options.database, options.albumId),
    }
}
