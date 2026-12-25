import type { AppDatabase } from '../../data/database'
import { downloadPixivWorks, type PixivDownloadClient, type PixivDownloadLogger } from './download'
import { mergeAssetTags } from '../../data/tags'
import { yieldToEventLoop } from '../../data/util'
import {
    clearPixivLocalFileMark,
    hasCompleteLocalPages,
    linkLocalPixivAssetFiles,
    readLocalWorkPageExpectation,
    scanLocalPixivAssetFiles,
    type LocalPixivAssetFile,
} from './local-cache'
import { markPixivWorksLocal } from './store'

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
 * 已有失败/部分完成记录的作品同样保留在候选中（完成前可以继续补齐缺失页），
 * 冷却期由候选列表查询单独排除。
 */
const MISSING_WORKS_CONDITION = `
    COALESCE(work.status, '') <> 'missing'
    AND (
        (
            work.has_local_ever = 0
            AND NOT EXISTS (
                SELECT 1
                FROM pixiv_links AS link
                JOIN assets AS asset
                  ON asset.album_id = link.album_id
                 AND asset.seq = link.asset_seq
                 AND asset.deleted_at IS NULL
                WHERE link.album_id = ? AND link.illust_id = work.id
            )
        )
        OR EXISTS (
            SELECT 1
            FROM pixiv_fill_retries AS retry
            WHERE retry.album_id = ? AND retry.illust_id = work.id
        )
    )`

/** 补齐失败后的基础冷却（秒）。 */
const FILL_RETRY_BASE_SECONDS = 5 * 60

/** 补齐失败后的冷却上限（秒）。 */
const FILL_RETRY_MAX_SECONDS = 24 * 60 * 60

/**
 * 计算作品补齐失败后的重试冷却秒数。
 *
 * 指数增长并封顶：失败作品在冷却期内退出候选队列，让后面的作品先被处理，
 * 冷却结束后再回来重试，避免队首少量坏数据长期阻塞整轮补齐。
 *
 * @param attempts 已失败次数（从 1 起）
 * @returns 冷却秒数
 */
function fillRetryDelaySeconds(attempts: number): number {
    const exponent = Math.min(10, Math.max(0, attempts - 1))
    return Math.min(FILL_RETRY_MAX_SECONDS, FILL_RETRY_BASE_SECONDS * 2 ** exponent)
}

/**
 * 记录作品补齐失败/部分完成，按次数退避下次重试时间。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @param nowMs 当前时间（毫秒）
 * @returns 无
 */
function recordFillRetry(
    database: AppDatabase,
    albumId: string,
    illustId: string,
    nowMs: number,
): void {
    const existing = database
        .prepare('SELECT attempts FROM pixiv_fill_retries WHERE album_id = ? AND illust_id = ?')
        .get(albumId, illustId) as { attempts: number } | undefined
    const attempts = (existing?.attempts ?? 0) + 1
    const nowSec = Math.floor(nowMs / 1000)
    database
        .prepare(
            `INSERT INTO pixiv_fill_retries
                (album_id, illust_id, attempts, next_retry_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (album_id, illust_id) DO UPDATE SET
                 attempts = excluded.attempts,
                 next_retry_at = excluded.next_retry_at,
                 updated_at = excluded.updated_at`,
        )
        .run(albumId, illustId, attempts, nowSec + fillRetryDelaySeconds(attempts), nowSec)
}

/**
 * 清除已完成作品的补齐重试记录。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustIds 作品 ID 列表
 * @returns 无
 */
function clearFillRetries(
    database: AppDatabase,
    albumId: string,
    illustIds: readonly string[],
): void {
    if (illustIds.length === 0) {
        return
    }
    const statement = database.prepare(
        'DELETE FROM pixiv_fill_retries WHERE album_id = ? AND illust_id = ?',
    )
    for (const illustId of illustIds) {
        statement.run(albumId, illustId)
    }
}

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
        .get(albumId, albumId) as { total: number } | undefined
    return row?.total ?? 0
}

/**
 * 按最近更新倒序取一批待补齐作品的 ID。
 *
 * 处于重试冷却期的作品会被跳过，让后面的作品先被处理；冷却结束或已完成清除记录后
 * 才会重新进入候选。最新更新的作品优先，但不会因队首持续失败而长期阻塞。
 *
 * @param database 应用数据库
 * @param albumId 目标相册 ID
 * @param limit 最多返回的条数
 * @param nowMs 当前时间（毫秒）
 * @returns 作品 ID 列表
 */
function listMissingLibraryWorkIds(
    database: AppDatabase,
    albumId: string,
    limit: number,
    nowMs: number,
): string[] {
    const nowSec = Math.floor(nowMs / 1000)
    const rows = database
        .prepare(
            `SELECT work.id AS id
             FROM pixiv_illusts AS work
             WHERE ${MISSING_WORKS_CONDITION}
               AND NOT EXISTS (
                   SELECT 1
                   FROM pixiv_fill_retries AS blocked
                   WHERE blocked.album_id = ?
                     AND blocked.illust_id = work.id
                     AND blocked.next_retry_at > ?
               )
             ORDER BY work.updated_at DESC, work.id DESC
             LIMIT ?`,
        )
        .all(albumId, albumId, albumId, nowSec, Math.max(1, Math.trunc(limit))) as unknown as {
        id: string
    }[]
    return rows.map((row) => row.id)
}

/** 每件作品合并到本地资产上的最大标签数。 */
const MAX_LOCAL_ASSOCIATION_TAGS = 20

/**
 * 把相册里已有的 Pixiv 文件直接关联到资料库作品，不联网。
 *
 * 只读本地资产文件与作品缓存：文件名命中的页补 `pixiv_links`，把缓存里已有的
 * 作者/标签数据合并到资产，并标记本地存在；不重写作品缓存，不请求上游。
 *
 * @param database 应用数据库
 * @param albumId 目标相册
 * @param illustId 作品 ID
 * @returns 关联的页数与是否已经完整到无需下载
 */
function associateLocalLibraryWork(
    database: AppDatabase,
    albumId: string,
    illustId: string,
): { readonly complete: boolean; readonly pages: number } {
    const scanned = scanLocalPixivAssetFiles(database, albumId, illustId)
    const files: LocalPixivAssetFile[] = [
        ...scanned.pages.values(),
        ...(scanned.gif === null ? [] : [scanned.gif]),
    ]
    if (files.length === 0) {
        return { complete: false, pages: 0 }
    }
    linkLocalPixivAssetFiles(database, albumId, illustId, files)
    const row = database
        .prepare('SELECT tags_json, translated_tags_json FROM pixiv_illusts WHERE id = ?')
        .get(illustId) as
        { tags_json: string | null; translated_tags_json: string | null } | undefined
    const tags: string[] = []
    const seen = new Set<string>()
    for (const raw of [
        ...parseTagsJson(row?.tags_json ?? null),
        ...parseTagsJson(row?.translated_tags_json ?? null),
    ]) {
        const name = raw.trim()
        if (name.length === 0 || seen.has(name)) {
            continue
        }
        seen.add(name)
        tags.push(name)
        if (tags.length >= MAX_LOCAL_ASSOCIATION_TAGS) {
            break
        }
    }
    if (tags.length > 0) {
        const seqs = new Set(files.map((file) => file.seq))
        for (const seq of seqs) {
            mergeAssetTags(database, albumId, seq, tags)
        }
    }
    if (scanned.gif !== null) {
        markPixivWorksLocal(database, [illustId], Date.now())
        clearPixivLocalFileMark(database, albumId, illustId)
        return { complete: true, pages: 1 }
    }
    const expectation = readLocalWorkPageExpectation(database, illustId)
    const complete =
        expectation !== null &&
        hasCompleteLocalPages(new Set(scanned.pages.keys()), expectation.pageCount)
    if (complete) {
        // 只有完整覆盖期望页才置本地标记并清缺失标记；部分文件先建立关联，
        // 后续交给下载路径补齐剩余页，避免半成品被当成已补齐而遗留缺页。
        markPixivWorksLocal(database, [illustId], Date.now())
        clearPixivLocalFileMark(database, albumId, illustId)
    }
    return { complete, pages: scanned.pages.size }
}

/**
 * 解析作品缓存里的标签 JSON。
 *
 * @param raw 原始 JSON 文本
 * @returns 标签数组；非法时为空
 */
function parseTagsJson(raw: string | null): string[] {
    if (raw === null || raw.length === 0) {
        return []
    }
    try {
        const parsed: unknown = JSON.parse(raw)
        return Array.isArray(parsed)
            ? parsed.filter((tag): tag is string => typeof tag === 'string')
            : []
    } catch {
        return []
    }
}

/**
 * 把资料库里「只有元数据、没有本地副本」的作品下载进相册。
 *
 * 收藏同步只写作品缓存，数量要涨必须真正把原图落进相册：这里按批取待补齐的作品，
 * 逐批调用 {@link downloadPixivWorks}，每批结束回报一次进度。已尝试过但下载失败的作品
 * 会被排除在后续批次之外，连续失败达到 {@link FILL_MAX_CONSECUTIVE_FAILURES} 时收尾，
 * 剩余部分留给下一轮同步继续，不会因为上游抖动把整轮拖成死循环。
 *
 * 相册里已有同名 Pixiv 文件时先直接建立关联（零网络请求），完整覆盖的作品不再进入下载。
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
    const now = options.now ?? Date.now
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
        const candidates = listMissingLibraryWorkIds(
            options.database,
            options.albumId,
            scanLimit,
            now(),
        )
        const batch = candidates.filter((id) => !attempted.has(id)).slice(0, batchSize)
        if (batch.length === 0) {
            break
        }
        for (const id of batch) {
            attempted.add(id)
        }
        const needDownload: string[] = []
        let reusedWorks = 0
        for (const id of batch) {
            if (isAborted(options.signal)) {
                break
            }
            await options.waitIfPaused?.()
            options.onProgress?.(done, total, id)
            await yieldToEventLoop()
            const association = associateLocalLibraryWork(options.database, options.albumId, id)
            if (association.complete) {
                clearFillRetries(options.database, options.albumId, [id])
                works += 1
                pages += association.pages
                done += 1
                reusedWorks += 1
                options.onProgress?.(done, total)
                continue
            }
            needDownload.push(id)
        }
        if (needDownload.length === 0) {
            if (reusedWorks > 0) {
                consecutiveFailed = 0
            }
            continue
        }
        options.onProgress?.(done, total, needDownload[0])
        const result = await download({
            database: options.database,
            dataDir: options.dataDir,
            client: options.client,
            illustIds: needDownload,
            target: { kind: 'album', albumId: options.albumId },
            ugoiraToGif: options.ugoiraToGif,
            bookmarkAfter: options.bookmarkAfter,
            ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }),
            ...(options.logger === undefined ? {} : { logger: options.logger }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.waitIfPaused === undefined ? {} : { waitIfPaused: options.waitIfPaused }),
            ...(options.now === undefined ? {} : { now: options.now }),
        })
        const batchIds = new Set(needDownload)
        const incompleteIds = [
            ...new Set([...result.failedIllustIds, ...result.partialIllustIds]),
        ].filter((id) => batchIds.has(id))
        const incompleteSet = new Set(incompleteIds)
        clearFillRetries(
            options.database,
            options.albumId,
            needDownload.filter((id) => !incompleteSet.has(id)),
        )
        for (const id of incompleteIds) {
            recordFillRetry(options.database, options.albumId, id, now())
        }
        works += result.works
        pages += result.pages
        failed += result.failed + result.partialIllustIds.length
        done += needDownload.length
        options.onProgress?.(done, total)
        consecutiveFailed =
            result.works > 0 || reusedWorks > 0 ? 0 : consecutiveFailed + needDownload.length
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
