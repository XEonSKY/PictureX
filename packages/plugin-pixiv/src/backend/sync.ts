import { AppError, parsePixivFilename, type PixivWork } from '@picturex/contracts'
import type { AppDatabase } from '@picturex/core/db'
import { mergeAssetTags, normalizeTagKey } from '@picturex/core/tags'
import { linkAuthorIds } from './author-link'
import { PixivClient, getSharedPixivClient, type PixivIllustDetail } from './client'
import { isPixivRateLimitError, pixivRateLimitWaitMs } from './client'
import { ensurePixivCredentials, savePixivCredentials } from './credentials'
import { downloadPixivWorks, type PixivDownloadLogger } from './download'
import {
    clearPixivLocalFileMark,
    isAssetFilePresent,
    loadCachedIllustDetails,
    loadPixivLocalFileMarks,
    markPixivLocalFileMissing,
    resolveAlbumMediaRoot,
} from './local-cache'
import { parseJsonStringArray } from './json-array'
import { downloadMissingPages } from './pages'
import { resolveDeviceId, upsertPixivWork } from './store'

/**
 * 同步流程使用的客户端能力。
 *
 * 只声明同步真正会调用到的方法；收藏写入可选，自动补收藏在缺失实现时静默跳过。
 */
interface PixivSyncClient {
    /**
     * 获取插画详情。
     *
     * @param id 插画 ID
     * @returns 插画详情
     */
    illustDetail(id: string): Promise<PixivIllustDetail>
    /**
     * 收藏或取消收藏作品（可选）。
     *
     * @param illustId 插画 ID
     * @param bookmarked 目标状态
     * @param restrict 收藏可见性
     * @returns 写入后的收藏状态
     */
    setBookmark?(
        illustId: string,
        bookmarked: boolean,
        restrict?: 'public' | 'private',
    ): Promise<unknown>
}

/** 默认单批关联的资产数量。 */
const DEFAULT_LIMIT = 100

/** 单次同步任务最多处理的资产数量；达到上限后提前收尾，提示用户再跑一次。 */
const MAX_ASSETS_PER_RUN = 5000

/**
 * 判断取消信号是否已触发。
 *
 * 包成函数而不是直接比较：长循环里 signal.aborted 会被 TypeScript 在首次判断后
 * 收窄成 false，再判断一次就成了「无意义比较」；而它实际可能在 await 期间被置位。
 *
 * @param signal 取消信号
 * @returns 已取消时返回 true
 */
function isAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true
}

/**
 * 等待指定毫秒。
 *
 * @param ms 等待时长
 * @returns 等待完成后兑现
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        globalThis.setTimeout(resolve, ms)
    })
}

/** 单个资产最多新增绑定的 Pixiv 标签数。 */
const MAX_TAGS_PER_ASSET = 20

/**
 * 收集作品的标签名，供资产标签合并写入。
 *
 * 上游标签与译名合并后去空、按标签归一化键去重，只保留前 {@link MAX_TAGS_PER_ASSET} 个；
 * 截断只限制新增绑定，不参与任何解绑计算。
 *
 * @param detail 作品详情
 * @returns 归一化后的标签名
 */
function collectAssetTagNames(detail: PixivIllustDetail): string[] {
    const names: string[] = []
    const seen = new Set<string>()
    for (const raw of [...detail.tags, ...detail.translatedTags]) {
        const name = raw.trim()
        if (name.length === 0) {
            continue
        }
        const key = normalizeTagKey(name)
        if (seen.has(key)) {
            continue
        }
        seen.add(key)
        names.push(name)
        if (names.length >= MAX_TAGS_PER_ASSET) {
            break
        }
    }
    return names
}

/**
 * 取批时的超额倍数。
 *
 * 去重会丢掉同作品的多余分P，多取一些才能保证去重后仍凑满一批。
 */
const PENDING_OVERSCAN = 4

/** 作品缓存的过期阈值（毫秒）：超过后下一轮同步会重新拉取详情。 */
const WORK_STALE_MS = 7 * 24 * 60 * 60 * 1000

/** 同步游标：上一批处理到的位置（排序键是 added_at DESC, seq DESC）。 */
interface PixivSyncCursor {
    /** 资产的添加时间 */
    readonly addedAt: number
    /** 资产序号 */
    readonly seq: number
}

/** 待关联的资产行。 */
interface PendingAssetRow {
    /** 资产序号 */
    readonly seq: number
    /** 原始文件名 */
    readonly filename: string
    /** 媒体文件相对路径，用于判断本地文件是否仍在 */
    readonly storage_key: string
    /** 资产添加时间，用于写同步游标 */
    readonly added_at: number
}

/** 同步进度载荷。 */
interface PixivSyncProgress {
    /** 已处理资产数 */
    readonly done: number
    /** 本轮待处理资产总数，取自待同步筛选结果的 SQL COUNT */
    readonly total: number
    /** 当前处理条目的展示名（作品号或文件名）；结束时清空为 null */
    readonly current?: string | null
}

/** Pixiv 同步选项。 */
export interface PixivSyncOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，用于读写 pixiv.json 凭据 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 指定资产序号，省略时按添加时间倒序处理全部待同步资产 */
    readonly seqs?: readonly number[]
    /** 单批处理的资产数量（每批之后重新查询待同步集合）；省略或 0 时使用默认值 100 */
    readonly limit?: number
    /** 是否把本相册缺失的分P 原图下载进相册，默认 true */
    readonly downloadMissingPages?: boolean
    /**
     * 是否重新拉取已完整缓存的过期作品，默认 false。
     *
     * 关闭时只同步缺链接、缺字段或本地文件缺失的资产，已经完整且本地存在的作品
     * 不会因为缓存超过 7 天而重新进入队列。
     */
    readonly refreshStale?: boolean
    /** 本机设备 ID，用于给新下载的分P 生成全局资产 ID；省略时取相册内已有资产 */
    readonly deviceId?: string
    /** 进度回调，任务开始时会先以 0 / total 回调一次 */
    readonly onProgress?: (progress: PixivSyncProgress) => void
    /** 注入分P 下载使用的 fetch，省略时走带代理与限流的模块化请求 */
    readonly fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
    /** 取消信号，触发后在下一个资产前停止 */
    readonly signal?: AbortSignal
    /** 注入客户端工厂，省略时使用真实 Pixiv 客户端 */
    readonly clientFactory?: (accessToken: string) => PixivSyncClient
    /**
     * 同步中新发现作品的自动下载目标相册。
     *
     * 为 null 或省略时不自动下载；实际是否下载还要看 {@link autoDownloadBookmarked}。
     */
    readonly autoDownloadAlbumId?: string | null
    /**
     * 是否把「目标相册里还没有副本」的作品自动下载到 {@link autoDownloadAlbumId}。
     *
     * 判定以相册内是否已有该作品的本地资产为准，因此早先同步过元数据、
     * 当时没开自动下载或下载失败的作品，会在后续同步里补上。
     */
    readonly autoDownloadBookmarked?: boolean
    /** 是否把本次同步中下载过分P 的作品顺手在 Pixiv 上补收藏 */
    readonly autoBookmarkAfterDownload?: boolean
    /** 日志；自动下载与自动收藏都是 best-effort，失败只记日志不影响同步结果 */
    readonly logger?: PixivDownloadLogger
}

/** Pixiv 同步统计。 */
export interface PixivSyncResult {
    /** 成功关联的资产数 */
    readonly linked: number
    /** 文件名无 ID 或作品已删除的资产数 */
    readonly missing: number
    /** 请求或写入失败的资产数 */
    readonly failed: number
    /** 本轮按昵称唯一匹配自动补出的作者 ID 数量 */
    readonly authorsLinked: number
    /** 本轮用本地缓存直接完成（作者与标签齐全，未请求上游）的作品数 */
    readonly fromCache: number
    /** 本轮向上游拉取详情的作品数 */
    readonly fetched: number
    /** 本轮因「记录在且本地文件在」而整批跳过详情请求的资产数 */
    readonly skipped: number
    /** 本轮发现记录在但本地文件缺失、只打标记的资产数 */
    readonly fileMissing: number
    /** 本轮新下载并登记进相册的分P 数量 */
    readonly downloaded: number
    /** 本轮下载失败的分P 数量 */
    readonly downloadFailed: number
    /** 达到单次任务安全上限（5000 个资产）而提前收尾时为 true */
    readonly truncated?: boolean
}

/**
 * 构造待同步资产筛选条件。
 *
 * 三类资产会进入待同步集合：尚无 `pixiv_links` 的资产；已有链接但本地作品缓存
 * 的作者 ID 为空（`NULL` 或空串，收藏资料库早期写入的行就是这种）、
 * 分页原图或原文标签缺失（`NULL`、空数组、`null`、非法 JSON）或 `fetched_at`
 * 超过 {@link WORK_STALE_MS} 的资产；以及本相册在 `pixiv_marks` 里被标记为
 * 「本地文件缺失」的作品——它的记录虽然齐全，但本地媒体已经不在了，必须继续
 * 出现在待同步集合里，不能被「整批跳过」顺带漏掉。三项齐全且仍新鲜的缓存不会再发上游请求。
 * `status = 'missing'` 的作品在过期窗口内不再被挑选，避免每轮对同一件已删除作品重试；
 * 窗口过后允许再试一次，防止一次误判让作品永久卡在缺失状态。
 *
 * 列表查询与总数查询共用同一份条件，避免两处过滤条件漂移导致 total 与实际不符。
 *
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时不过滤
 * @param excludeSeqs 本轮已处理过的序号，用于翻批时排除
 * @returns SQL 条件与绑定参数（不含 limit）
 */
function pendingWhere(
    albumId: string,
    seqs: readonly number[] | undefined,
    excludeSeqs: readonly number[],
    cursor?: PixivSyncCursor | null,
    refreshStale = false,
): { clause: string; params: Array<string | number> } {
    const staleBefore = Date.now() - WORK_STALE_MS
    const staleCondition = refreshStale ? 'OR work.fetched_at < ?' : ''
    const conditions = [
        'album_id = ?',
        'deleted_at IS NULL',
        /*
         * 只处理看起来像 Pixiv 命名的资产：相册里常有普通照片，逐张计入待同步
         * 会让进度分母虚高、结果里出现大量 missing。已有链接的资产继续保留，
         * 兼容用户改名后仍需要刷新作品信息的场景。
         */
        `(
            filename GLOB '*[0-9]_p[0-9]*'
            OR filename GLOB '[0-9][0-9][0-9][0-9][0-9]*'
            OR EXISTS (
                SELECT 1 FROM pixiv_links AS linked
                WHERE linked.album_id = assets.album_id AND linked.asset_seq = assets.seq
            )
        )`,
        `(
            NOT EXISTS (
                SELECT 1 FROM pixiv_links AS link
                WHERE link.album_id = assets.album_id AND link.asset_seq = assets.seq
            )
            OR EXISTS (
                SELECT 1 FROM pixiv_links AS link
                LEFT JOIN pixiv_illusts AS work ON work.id = link.illust_id
                WHERE link.album_id = assets.album_id AND link.asset_seq = assets.seq
                  AND (
                      work.id IS NULL
                      OR work.user_id IS NULL
                      OR work.user_id = ''
                      OR work.page_urls_json IS NULL
                      OR json_valid(work.page_urls_json) = 0
                      OR json_array_length(work.page_urls_json) = 0
                      OR json_valid(work.tags_json) = 0
                      OR json_array_length(work.tags_json) = 0
                      ${staleCondition}
                  )
            )
            OR EXISTS (
                SELECT 1 FROM pixiv_marks AS mark
                WHERE mark.album_id = assets.album_id
                  AND mark.illust_id = (
                      SELECT link2.illust_id FROM pixiv_links AS link2
                      WHERE link2.album_id = assets.album_id
                        AND link2.asset_seq = assets.seq
                  )
            )
        )`,
    ]
    const params: Array<string | number> = refreshStale ? [albumId, staleBefore] : [albumId]
    if (seqs && seqs.length > 0) {
        conditions.push(`seq IN (${seqs.map(() => '?').join(', ')})`)
        params.push(...seqs)
    }
    if (excludeSeqs.length > 0) {
        conditions.push(`seq NOT IN (${excludeSeqs.map(() => '?').join(', ')})`)
        params.push(...excludeSeqs)
    }
    if (cursor) {
        // 只取比游标更旧的行：中断前已处理过的前缀不再重扫。
        conditions.push('(added_at < ? OR (added_at = ? AND seq < ?))')
        params.push(cursor.addedAt, cursor.addedAt, cursor.seq)
    }
    return { clause: conditions.join(' AND '), params }
}

/**
 * 查询待同步 Pixiv 作品信息的未删除资产。
 *
 * 每批都要重新查询，不能把整轮列表缓存下来：补页下载会在批次之间新增资产，
 * 缓存列表会让新资产永远排不进本轮。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时不过滤
 * @param limit 单批最大返回数量
 * @param excludeSeqs 本轮已处理过的序号
 * @returns 待关联资产行，按添加时间倒序
 */
function listPendingAssets(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
    limit: number,
    excludeSeqs: readonly number[] = [],
    cursor?: PixivSyncCursor | null,
    refreshStale = false,
): PendingAssetRow[] {
    const { clause, params } = pendingWhere(albumId, seqs, excludeSeqs, cursor, refreshStale)
    // 取批时多取一部分，供去重后仍有足够的条目；去重在 JS 侧按作品号做，
    // 避免同一件作品的多个分P 在队列里各占一格。
    const rows = database
        .prepare(
            `SELECT seq, filename, storage_key, added_at FROM assets
             WHERE ${clause}
             ORDER BY added_at DESC, seq DESC LIMIT ?`,
        )
        .all(...params, limit * PENDING_OVERSCAN) as unknown as PendingAssetRow[]
    return dedupeByIllust(rows).slice(0, limit)
}

/**
 * 读取相册的同步游标。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 游标；没有记录时为 null
 */
function readSyncCursor(database: AppDatabase, albumId: string): PixivSyncCursor | null {
    const row = database
        .prepare('SELECT added_at, seq FROM pixiv_sync_checkpoints WHERE album_id = ?')
        .get(albumId) as { added_at: number; seq: number } | undefined
    return row ? { addedAt: row.added_at, seq: row.seq } : null
}

/**
 * 写入相册的同步游标；每批之后覆盖一次，任务中断也不丢进度。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param cursor 游标
 * @returns 无
 */
function saveSyncCursor(database: AppDatabase, albumId: string, cursor: PixivSyncCursor): void {
    database
        .prepare(
            `INSERT INTO pixiv_sync_checkpoints (album_id, added_at, seq, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(album_id) DO UPDATE SET
                 added_at = excluded.added_at,
                 seq = excluded.seq,
                 updated_at = excluded.updated_at`,
        )
        .run(albumId, cursor.addedAt, cursor.seq, Date.now())
}

/**
 * 清空相册的同步游标：本轮已经扫完，下次从头开始（用于重试本轮失败的条目）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
function clearSyncCursor(database: AppDatabase, albumId: string): void {
    database.prepare('DELETE FROM pixiv_sync_checkpoints WHERE album_id = ?').run(albumId)
}

/**
 * 按作品号去重待处理资产。
 *
 * 同一件作品的第 2..N 页并不需要各自的「同步名额」：详情只请求一次，链接却能一次写全。
 * 这里每批只保留每件作品的一个分P，其余页留到后续批次（届时已是本地缓存命中，几乎零成本），
 * 队列长度因此约等于作品数而不是分P 数。无法解析作品号的行一律保留。
 *
 * @param rows 待处理资产行，按添加时间倒序
 * @returns 去重后的资产行
 */
function dedupeByIllust(rows: readonly PendingAssetRow[]): PendingAssetRow[] {
    const seen = new Set<string>()
    const kept: PendingAssetRow[] = []
    for (const row of rows) {
        const parsed = parsePixivFilename(row.filename)
        if (!parsed) {
            kept.push(row)
            continue
        }
        if (seen.has(parsed.illustId)) {
            continue
        }
        seen.add(parsed.illustId)
        kept.push(row)
    }
    return kept
}

/**
 * 统计待同步资产总数。
 *
 * 用真实 SQL COUNT 作为进度分母，避免把首批长度当成总数后进度条永远走不满。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时不过滤
 * @param excludeSeqs 本轮已处理过的序号
 * @returns 待同步资产数
 */
function countPendingAssets(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
    excludeSeqs: readonly number[] = [],
    cursor?: PixivSyncCursor | null,
    refreshStale = false,
): number {
    const { clause, params } = pendingWhere(albumId, seqs, excludeSeqs, cursor, refreshStale)
    const row = database
        .prepare(`SELECT COUNT(*) AS total FROM assets WHERE ${clause}`)
        .get(...params) as { total: number } | undefined
    return row?.total ?? 0
}

/**
 * 判断错误是否表示作品不存在或已删除。
 *
 * 只认明确的 `NOT_FOUND` 错误码：上游返回 200 但响应体异常时属于可重试的
 * `UNAVAILABLE`，不能按"作品已删除"处理，否则一次坏响应会把作品永久标记为缺失。
 *
 * @param error 捕获的错误
 * @returns 作品不可用时返回 true
 */
function isMissingIllust(error: unknown): boolean {
    return error instanceof AppError && error.code === 'NOT_FOUND'
}

/**
 * 判断作品是否在过期窗口内被判定为上游不可用。
 *
 * 窗口内直接跳过，避免每轮都对同一件已删除作品发请求；窗口过后允许再试一次，
 * 这样一次误判（例如代理返回异常响应）不会让作品永久卡在缺失状态。
 *
 * @param database 应用数据库
 * @param illustId 插画 ID
 * @param checkedBefore 视为"仍然新鲜"的时间下界
 * @returns 窗口内已标记 missing 时返回 true
 */
function isPixivWorkMissing(
    database: AppDatabase,
    illustId: string,
    checkedBefore: number,
): boolean {
    const row = database
        .prepare("SELECT fetched_at FROM pixiv_illusts WHERE id = ? AND status = 'missing'")
        .get(illustId) as { fetched_at: number | null } | undefined
    return row !== undefined && (row.fetched_at ?? 0) >= checkedBefore
}

/**
 * 标记作品在上游已删除（404）。
 *
 * 行不存在时先插入占位行再更新状态；`status = 'missing'` 会让待同步筛选跳过该作品，
 * 避免每轮同步都对同一个已删除作品重试。
 *
 * @param database 应用数据库
 * @param illustId 插画 ID
 * @param fetchedAt 抓取时间戳
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
function markPixivWorkMissing(database: AppDatabase, illustId: string, fetchedAt: number): void {
    database
        .prepare(
            `INSERT OR IGNORE INTO pixiv_illusts (id, title, user_name, page_count, updated_at)
             VALUES (?, '', '', 0, ?)`,
        )
        .run(illustId, fetchedAt)
    database
        .prepare(
            `UPDATE pixiv_illusts
             SET status = 'missing', fetched_at = ?, updated_at = ?
             WHERE id = ?`,
        )
        .run(fetchedAt, fetchedAt, illustId)
}

/**
 * 把本次同步新发现的作品自动下载到设置里指定的相册。
 *
 * best-effort：任何失败都只记一条警告，绝不影响同步本身的统计与终态。
 *
 * @param options 同步选项
 * @param client 同步客户端
 * @param illustId 作品 ID
 * @returns 无
 */
async function autoDownloadNewWork(
    options: PixivSyncOptions,
    client: PixivSyncClient,
    illustId: string,
): Promise<void> {
    const albumId = options.autoDownloadAlbumId
    if (!albumId || options.autoDownloadBookmarked !== true) {
        return
    }
    /*
     * 以「目标相册里还没有这个作品」为准，而不是「本轮才第一次拉到详情」：
     * 早先同步过元数据、但当时没开自动下载或下载失败的作品，重新同步时必须补上，
     * 否则用户看到同步完成、相册却一直是空的。
     */
    const existing = options.database
        .prepare(
            `SELECT 1 FROM pixiv_links l
             JOIN assets a ON a.album_id = l.album_id AND a.seq = l.asset_seq
             WHERE l.album_id = ? AND l.illust_id = ? AND a.deleted_at IS NULL
             LIMIT 1`,
        )
        .get(albumId, illustId)
    if (existing) {
        return
    }
    try {
        await downloadPixivWorks({
            database: options.database,
            dataDir: options.dataDir,
            client,
            illustIds: [illustId],
            target: { kind: 'album', albumId },
            ugoiraToGif: true,
            bookmarkAfter: false,
            ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }),
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
            ...(options.logger === undefined ? {} : { logger: options.logger }),
        })
        options.logger?.info('Pixiv 自动下载完成', { illustId, albumId })
    } catch (error) {
        options.logger?.warn('Pixiv 自动下载失败', {
            illustId,
            albumId,
            message: error instanceof Error ? error.message : String(error),
        })
    }
}

/**
 * 为本次下载过分P 的作品补一次收藏。
 *
 * best-effort：客户端没有收藏能力、或上游写入失败时只记警告。
 *
 * @param options 同步选项
 * @param client 同步客户端
 * @param illustId 作品 ID
 * @returns 无
 */
async function bookmarkDownloadedWork(
    options: PixivSyncOptions,
    client: PixivSyncClient,
    illustId: string,
): Promise<void> {
    if (options.autoBookmarkAfterDownload !== true || !client.setBookmark) {
        return
    }
    try {
        await client.setBookmark(illustId, true, 'public')
    } catch (error) {
        options.logger?.warn('Pixiv 自动收藏失败', {
            illustId,
            message: error instanceof Error ? error.message : String(error),
        })
    }
}

/**
 * 自动关联作者 ID 的 best-effort 包装。
 *
 * 关联失败只影响作者列表的在线能力，不能中断作品同步，因此这里吞掉异常并记一条警告。
 *
 * @param database 应用数据库
 * @param logger 可选日志
 * @returns 本次回填的作者数；失败时为 0
 */
function linkAuthorIdsBestEffort(
    database: AppDatabase,
    logger: PixivDownloadLogger | undefined,
): number {
    try {
        return linkAuthorIds(database).linked
    } catch (error) {
        logger?.warn('Pixiv 作者 ID 自动关联失败', {
            message: error instanceof Error ? error.message : String(error),
        })
        return 0
    }
}

/**
 * 按文件名关联 Pixiv 插画、缓存作品信息并补全标签。
 *
 * 分页按批推进，每批都重查待同步集合（补页会在批次之间新增资产，缓存整轮列表会漏掉它们），
 * 进度分母用真实 SQL COUNT；单次任务最多处理 5000 个资产，超出时带 truncated: true 收尾。
 *
 * @param options 同步选项
 * @returns 关联统计
 * @throws {AppError} 未登录 Pixiv、刷新令牌失效或访问令牌缺失时抛出
 */
export async function syncAlbumPixiv(options: PixivSyncOptions): Promise<PixivSyncResult> {
    const credentials = await ensurePixivCredentials(options.dataDir)
    const factory =
        options.clientFactory ?? ((accessToken: string) => new PixivClient({ accessToken }))
    const client = factory(credentials.accessToken)
    const batchSize =
        options.limit !== undefined && options.limit > 0 ? options.limit : DEFAULT_LIMIT

    const details = new Map<string, PixivIllustDetail>()
    const unavailable = new Set<string>()
    /** 本轮已请求失败的插画：同一作品其余分P 直接计失败，不再重复打上游。 */
    const failures = new Map<string, unknown>()
    /** 本轮已做过缺页检查的作品，避免同一作品的多页反复查库。 */
    const checkedPages = new Set<string>()
    /** 本轮已经尝试过自动下载的作品：同一作品多分P 只试一次。 */
    const autoDownloadChecked = new Set<string>()
    const missingFreshAfter = Date.now() - WORK_STALE_MS
    if (options.autoDownloadBookmarked === true && !options.autoDownloadAlbumId) {
        options.logger?.warn('已开启自动下载，但没有选择目标相册，本轮不会入库任何作品')
    }
    const wantDownload = options.downloadMissingPages !== false
    let deviceId = ''
    let linked = 0
    let missing = 0
    let failed = 0
    let authorsLinked = 0
    let fromCache = 0
    let fetched = 0
    let skipped = 0
    let downloaded = 0
    let downloadFailed = 0
    /** 本轮已处理的资产序号：翻批查询时排除，避免失败资产被无限重试。 */
    const visited: number[] = []
    const visitedSet = new Set<number>()
    let done = 0
    /*
     * 只有「全量同步」（未指定序号与单批上限）才续跑：
     * 指定序号时用户期望的就是把这几个资产处理完，跳过前缀反而会漏。
     */
    const resumable = options.seqs === undefined
    const refreshStale = options.refreshStale === true
    /*
     * 游标只用于本轮的**首次查询**：批内靠 visited 排除，
     * 否则后续批次会被游标挡掉同作品还没处理完的分P。
     */
    let startCursor = resumable ? readSyncCursor(options.database, options.albumId) : null
    let savedCursor: PixivSyncCursor | null = startCursor
    if (startCursor) {
        options.logger?.info('Pixiv 同步从上次中断处继续', startCursor)
    }
    let total = countPendingAssets(
        options.database,
        options.albumId,
        options.seqs,
        [],
        startCursor,
        refreshStale,
    )
    let truncated = false
    /** 相册媒体根；undefined 表示尚未解析，null 表示相册根不可用。 */
    let albumMediaRoot: string | null | undefined
    /** 本轮因本地文件缺失而被标记的作品数，用于日志观测。 */
    let fileMissing = 0
    // 任务开始就先报总数，避免界面长期停在「0 / 未知」。
    options.onProgress?.({ done, total, current: null })
    batches: for (;;) {
        if (options.signal?.aborted === true) {
            break
        }
        // 每批都重新查询：新补的缺页资产要能排进下一批。
        const batch = listPendingAssets(
            options.database,
            options.albumId,
            options.seqs,
            batchSize,
            visited,
            startCursor,
            refreshStale,
        )
        startCursor = null
        if (batch.length === 0) {
            break
        }
        // 拉取前按作品 ID 集合一次批量取本地完整缓存：整批命中时既能跳过详情请求，也不必逐资产查库。
        const lookupIds = [
            ...new Set(
                batch
                    .map((asset) => parsePixivFilename(asset.filename)?.illustId)
                    .filter((id): id is string => typeof id === 'string' && !details.has(id)),
            ),
        ]
        const cachedBatch =
            lookupIds.length > 0
                ? loadCachedIllustDetails(options.database, lookupIds)
                : new Map<string, PixivIllustDetail>()
        /** 本批已被标记「本地文件缺失」的作品：仍要关联，但绝不算干净跳过。 */
        const missingMarks =
            cachedBatch.size > 0
                ? loadPixivLocalFileMarks(options.database, options.albumId, [
                      ...cachedBatch.keys(),
                  ])
                : new Set<string>()
        /** 本批干净跳过的资产数（缓存完整且本地文件仍在）。 */
        let batchSkipped = 0
        /** 本批因本地文件缺失而被标记的资产数。 */
        let batchFileMissing = 0
        /** 本批已检查过本地文件、确认还在的作品：后续分P 不必重复检查与重复查缺页。 */
        const presentIds = new Set<string>()
        /** 本批已合并过标签的资产序号：去重键是资产（本批固定同一相册），多分P 各写一次。 */
        const taggedAssets = new Set<number>()

        for (const asset of batch) {
            if (isAborted(options.signal)) {
                break batches
            }
            if (visitedSet.size >= MAX_ASSETS_PER_RUN) {
                // 达到单次任务安全上限：停在这里，让任务正常完成并提示再跑一次。
                truncated = true
                break batches
            }
            visitedSet.add(asset.seq)
            visited.push(asset.seq)
            const parsed = parsePixivFilename(asset.filename)
            options.onProgress?.({
                done,
                total,
                current: parsed ? parsed.illustId : asset.filename,
            })
            try {
                if (!parsed) {
                    missing += 1
                    continue
                }
                /** 本资产是否命中了完整的本地作品缓存。 */
                let cached = false
                /** 本资产的媒体文件是否确认仍在本地；只在命中本地缓存时判断。 */
                let present = false
                let detail = details.get(parsed.illustId)
                if (!detail) {
                    // 批量查询命中的完整本地缓存：直接用本地数据补链接与资产标签，
                    // 既不请求上游，也不重复写作品表。
                    const hit = cachedBatch.get(parsed.illustId)
                    if (hit) {
                        cached = true
                        details.set(parsed.illustId, hit)
                        detail = hit
                        fromCache += 1
                        if (albumMediaRoot === undefined) {
                            albumMediaRoot = resolveAlbumMediaRoot(
                                options.database,
                                options.albumId,
                            )
                        }
                        /** 整批跳过与打标记都以「本资产的媒体文件是否还在」为准，与旧标记无关。 */
                        present =
                            presentIds.has(parsed.illustId) ||
                            isAssetFilePresent(albumMediaRoot, asset.storage_key)
                        // 记录在且文件在即可整批跳过；缺页补全走独立的「补全缺页原图」入口，
                        // 同步自己不按页数拦人，否则同一作品的多分P 会把队列反复拉长。
                        // 旧缺失标记不参与判定：文件已回来，标记属于过期状态，随后会被清掉。
                        const settled = present && !checkedPages.has(parsed.illustId)
                        if (settled) {
                            // 记录存在且本地文件在：整批跳过详情请求与作品表写入。
                            // 链接仍由后面的 INSERT OR IGNORE 补齐（幂等），标签沿用作品已有写入。
                            batchSkipped += 1
                            presentIds.add(parsed.illustId)
                            taggedAssets.add(asset.seq)
                        }
                        if (present) {
                            presentIds.add(parsed.illustId)
                            if (missingMarks.has(parsed.illustId)) {
                                // 文件与分P 都补齐了：旧的缺失标记已经过期，不再阻止后续分P 干净跳过。
                                missingMarks.delete(parsed.illustId)
                                clearPixivLocalFileMark(
                                    options.database,
                                    options.albumId,
                                    parsed.illustId,
                                )
                            }
                        } else {
                            // 记录在、本地文件却丢了：本轮只标记，交给后续在线补全，不算干净的跳过。
                            markPixivLocalFileMissing(
                                options.database,
                                options.albumId,
                                parsed.illustId,
                                Date.now(),
                            )
                            fileMissing += 1
                            batchFileMissing += 1
                        }
                    } else {
                        // 本轮刚判定为缺失或请求失败，或窗口内已被标记为 missing 的作品直接跳过。
                        if (
                            unavailable.has(parsed.illustId) ||
                            isPixivWorkMissing(options.database, parsed.illustId, missingFreshAfter)
                        ) {
                            missing += 1
                            continue
                        }
                        if (failures.has(parsed.illustId)) {
                            failed += 1
                            continue
                        }
                    }
                }
                if (!detail) {
                    let upstream: PixivIllustDetail | null = null
                    let rateLimitAttempts = 0
                    let stopBatches = false
                    for (;;) {
                        try {
                            upstream = await client.illustDetail(parsed.illustId)
                            break
                        } catch (error) {
                            if (isPixivRateLimitError(error) && !isAborted(options.signal)) {
                                if (rateLimitAttempts < 2) {
                                    rateLimitAttempts += 1
                                    const wait = Math.max(pixivRateLimitWaitMs(error), 1000)
                                    options.logger?.warn('Pixiv 同步被限流，稍后重试', {
                                        illustId: parsed.illustId,
                                        waitMs: wait,
                                    })
                                    await sleep(wait)
                                    continue
                                }
                                // 连续限流说明上游窗口还没恢复：停止本轮并保留游标，下次继续。
                                truncated = true
                                stopBatches = true
                                break
                            }
                            if (!isMissingIllust(error)) {
                                failures.set(parsed.illustId, error)
                                failed += 1
                                break
                            }
                            unavailable.add(parsed.illustId)
                            markPixivWorkMissing(options.database, parsed.illustId, Date.now())
                            missing += 1
                            break
                        }
                    }
                    if (stopBatches) {
                        break batches
                    }
                    if (!upstream) {
                        continue
                    }
                    details.set(parsed.illustId, upstream)
                    upsertPixivWork(options.database, upstream, Date.now())
                    fetched += 1
                    detail = upstream
                }
                /** 本资产合并写入的标签，缺页下载复用同一份。 */
                let assetTags: string[] = []
                try {
                    options.database
                        .prepare(
                            `INSERT OR IGNORE INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
                         VALUES (?, ?, ?, ?)`,
                        )
                        .run(options.albumId, asset.seq, parsed.illustId, parsed.pageIndex)
                    // 标签按资产合并写入：只补上游标签，绝不解绑用户手打或 AI 标签；
                    // 多分P 作品的每个落库资产都要写一次，所以按资产序号而不是作品号去重。
                    if (!taggedAssets.has(asset.seq)) {
                        const names = collectAssetTagNames(detail)
                        mergeAssetTags(options.database, options.albumId, asset.seq, names)
                        taggedAssets.add(asset.seq)
                        assetTags = names
                    }
                    linked += 1
                    // 记录与本地文件都在、也没有缺页要补：只剩关联要写，跳过缺页检查与自动下载。
                    if (
                        wantDownload &&
                        !checkedPages.has(parsed.illustId) &&
                        !(cached && present)
                    ) {
                        checkedPages.add(parsed.illustId)
                        if (deviceId.length === 0) {
                            deviceId = resolveDeviceId(
                                options.database,
                                options.albumId,
                                options.deviceId,
                            )
                        }
                        const pages = await downloadMissingPages({
                            database: options.database,
                            dataDir: options.dataDir,
                            albumId: options.albumId,
                            deviceId,
                            illustId: parsed.illustId,
                            urls: detail.urls,
                            tags: assetTags,
                            ...(options.signal ? { signal: options.signal } : {}),
                            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
                        })
                        downloaded += pages.downloaded
                        downloadFailed += pages.failed
                        if (pages.downloaded > 0) {
                            await bookmarkDownloadedWork(options, client, parsed.illustId)
                        }
                    }
                    // 纯元数据同步（downloadMissingPages=false）时绝不下载原图，自动下载同样跳过。
                    if (wantDownload && !autoDownloadChecked.has(parsed.illustId)) {
                        autoDownloadChecked.add(parsed.illustId)
                        await autoDownloadNewWork(options, client, parsed.illustId)
                    }
                } catch {
                    failed += 1
                }
            } finally {
                done += 1
                /*
                 * 游标本身按条推进（中断最多丢 20 条），但它只在下一轮首次查询时使用，
                 * 本轮后续批次仍靠 visited 排除，不会挡掉同作品还没处理的分P。
                 */
                if (resumable) {
                    savedCursor = { addedAt: asset.added_at, seq: asset.seq }
                    if (done % 20 === 0) {
                        saveSyncCursor(options.database, options.albumId, savedCursor)
                    }
                }
                options.onProgress?.({ done, total })
            }
        }
        // 跳过量必须可观测：干净跳过与「本地文件缺失只标记」分开计数，便于对照任务结果。
        skipped += batchSkipped
        if (batchSkipped + batchFileMissing > 0) {
            options.logger?.info('Pixiv 同步本地缓存批量命中', {
                skipped: batchSkipped,
                fileMissing: batchFileMissing,
            })
        }
        /*
         * 按批推进游标：批内还有同作品多分P 的去重与补页，
         * 中途推进会让本批被跳过的分P 永远排不回队列；一批处理完再落盘，
         * 中断最多丢一批（默认 100 条）的进度。
         */
        if (resumable && batch.length > 0) {
            const oldest = batch.reduce(
                (acc, asset) => {
                    const older =
                        asset.added_at < acc.addedAt ||
                        (asset.added_at === acc.addedAt && asset.seq < acc.seq)
                    return older ? { addedAt: asset.added_at, seq: asset.seq } : acc
                },
                { addedAt: batch[0]?.added_at ?? 0, seq: batch[0]?.seq ?? 0 },
            )
            savedCursor = oldest
            saveSyncCursor(options.database, options.albumId, oldest)
        }
        // 每批收尾时按昵称唯一匹配补一次作者 ID，失败只记日志，不中断同步。
        authorsLinked += linkAuthorIdsBestEffort(options.database, options.logger)
        // 批次之间用真实 COUNT 刷新分母：期间补进的新资产会让 total 变大，绝不变小。
        const remaining = countPendingAssets(
            options.database,
            options.albumId,
            options.seqs,
            visited,
            null,
            refreshStale,
        )
        total = Math.max(total, done + remaining)
        options.onProgress?.({ done, total })
    }

    if (resumable) {
        if (isAborted(options.signal) || truncated) {
            // 半途停下：保留游标，下次从这里继续。
            if (savedCursor !== null) {
                saveSyncCursor(options.database, options.albumId, savedCursor)
            }
        } else {
            // 整轮扫完：清掉游标，让下次从头重试本轮失败的条目。
            clearSyncCursor(options.database, options.albumId)
        }
    }
    // 提前 break（取消/达到上限）时批次收尾可能没执行，最后再补一次；函数天然幂等。
    authorsLinked += linkAuthorIdsBestEffort(options.database, options.logger)
    options.logger?.info('Pixiv 同步完成', { fromCache, fetched, skipped, fileMissing })
    savePixivCredentials(options.dataDir, { ...credentials, lastSyncAt: Date.now() })
    return {
        linked,
        missing,
        failed,
        authorsLinked,
        fromCache,
        fetched,
        skipped,
        fileMissing,
        downloaded,
        downloadFailed,
        ...(truncated ? { truncated } : {}),
    }
}

/**
 * 单作品同步选项。
 */
export interface PixivAssetSyncOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，用于读写 pixiv.json 凭据 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 是否忽略本地完整缓存强制请求上游，默认 false */
    readonly refresh?: boolean
    /** 注入客户端工厂，省略时使用进程内共享的 Pixiv 客户端 */
    readonly clientFactory?: (accessToken: string) => {
        /**
         * 获取插画详情。
         *
         * @param id 插画 ID
         * @returns 插画详情
         */
        illustDetail(id: string): Promise<PixivIllustDetail>
    }
}

/**
 * 读取资产在本地的 Pixiv 作品信息，不请求上游。
 *
 * 只拼同相册内同一作品的链接行，因此分P 映射始终与当前相册一致；
 * 资产没有链、作品行缺失或 JSON 损坏时返回 null 或空字段，而不是抛错。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 作品信息；资产没有 Pixiv 链接时为 null
 */
export function readAssetPixivWork(
    database: AppDatabase,
    albumId: string,
    seq: number,
): PixivWork | null {
    const row = database
        .prepare(
            `SELECT link.illust_id AS illust_id, link.page_index AS page_index,
                work.title AS title, work.user_name AS user_name, work.user_id AS user_id,
                work.page_count AS page_count, work.page_urls_json AS page_urls_json,
                work.tags_json AS tags_json, work.translated_tags_json AS translated_tags_json,
                work.is_ugoira AS is_ugoira, work.fetched_at AS fetched_at,
                work.status AS status
             FROM pixiv_links AS link
             LEFT JOIN pixiv_illusts AS work ON work.id = link.illust_id
             WHERE link.album_id = ? AND link.asset_seq = ?`,
        )
        .get(albumId, seq) as
        | {
              illust_id: string
              page_index: number
              title: string | null
              user_name: string | null
              user_id: string | null
              page_count: number | null
              page_urls_json: string | null
              tags_json: string | null
              translated_tags_json: string | null
              is_ugoira: number | null
              fetched_at: number | null
              status: string | null
          }
        | undefined
    if (!row) {
        return null
    }
    const pageRows = database
        .prepare(
            `SELECT asset_seq, page_index FROM pixiv_links
             WHERE album_id = ? AND illust_id = ?
             ORDER BY page_index ASC, asset_seq ASC`,
        )
        .all(albumId, row.illust_id) as unknown as {
        asset_seq: number
        page_index: number
    }[]
    return {
        illustId: row.illust_id,
        // 库里存 0 起的文件名页序号，对外按 1 起展示。
        pageIndex: row.page_index + 1,
        pageCount: row.page_count ?? 0,
        pageUrls: parseJsonStringArray(row.page_urls_json),
        title: row.title ?? '',
        userName: row.user_name ?? '',
        userId: row.user_id ?? '',
        tags: parseJsonStringArray(row.tags_json),
        translatedTags: parseJsonStringArray(row.translated_tags_json),
        isUgoira: row.is_ugoira === 1,
        status: row.status === 'missing' ? 'missing' : 'ok',
        fetchedAt: row.fetched_at ?? 0,
        pages: pageRows.map((page) => ({
            pageIndex: page.page_index + 1,
            seq: page.asset_seq,
        })),
    }
}

/**
 * 同步单个资产的 Pixiv 作品信息（同步执行，不进任务中心）。
 *
 * 本地已有完整数据（`status = 'ok'`、作者 ID 已补齐且分页原图非空）且未要求
 * refresh 时直接返回本地结果，不请求上游；上游 404 记为 missing 后抛出 NOT_FOUND。只请求一次详情，
 * 客户端沿用 {@link PixivClient} 的超时、限流与重试节奏。
 *
 * @param options 同步选项
 * @returns 同步后的作品信息
 * @throws {AppError} 资产不存在、文件名无作品号或上游不可用时抛出
 */
export async function syncAssetPixiv(options: PixivAssetSyncOptions): Promise<PixivWork> {
    const asset = options.database
        .prepare(
            `SELECT filename FROM assets
             WHERE album_id = ? AND seq = ? AND deleted_at IS NULL`,
        )
        .get(options.albumId, options.seq) as { filename: string } | undefined
    if (!asset) {
        throw new AppError('NOT_FOUND', '资产不存在')
    }
    const parsed = parsePixivFilename(asset.filename)
    if (!parsed) {
        throw new AppError('BAD_REQUEST', '文件名中识别不出 Pixiv 作品号')
    }

    const local = readAssetPixivWork(options.database, options.albumId, options.seq)
    if (local && options.refresh !== true) {
        const complete =
            local.status === 'ok' && local.pageUrls.length > 0 && local.userId.length > 0
        // 已判定删除的作品在过期窗口内直接返回本地结论，避免每次打开面板都重试。
        const missingFresh =
            local.status === 'missing' && local.fetchedAt >= Date.now() - WORK_STALE_MS
        if (complete || missingFresh) {
            return local
        }
    }

    const credentials = await ensurePixivCredentials(options.dataDir)
    const factory =
        options.clientFactory ?? ((accessToken: string) => getSharedPixivClient(accessToken))
    const client = factory(credentials.accessToken)
    let detail: PixivIllustDetail
    try {
        detail = await client.illustDetail(parsed.illustId)
    } catch (error) {
        if (isMissingIllust(error)) {
            markPixivWorkMissing(options.database, parsed.illustId, Date.now())
        }
        throw error
    }

    const fetchedAt = Date.now()
    upsertPixivWork(options.database, detail, fetchedAt)
    options.database
        .prepare(
            `INSERT OR IGNORE INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        )
        .run(options.albumId, options.seq, parsed.illustId, parsed.pageIndex)
    // 标签按资产合并写入：只补上游标签，保留用户手打与 AI 标签。
    mergeAssetTags(options.database, options.albumId, options.seq, collectAssetTagNames(detail))
    savePixivCredentials(options.dataDir, { ...credentials, lastSyncAt: fetchedAt })

    const work = readAssetPixivWork(options.database, options.albumId, options.seq)
    if (!work) {
        throw new AppError('INTERNAL', 'Pixiv 作品写入后无法读取')
    }
    return work
}
