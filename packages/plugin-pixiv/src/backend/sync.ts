import { AppError, parsePixivFilename, type PixivWork } from '@picturex/contracts'
import type { AppDatabase } from '@picturex/core/db'
import { syncAlbumMeta, syncAlbumTags } from '@picturex/core/album'
import { mergeAssetTags, normalizeTagKey } from '@picturex/core/tags'
import { linkAuthorIds } from './author-link'
import { PixivClient, getSharedPixivClient, type PixivIllustDetail } from './client'
import { isPixivRateLimitError, pixivRateLimitRemainingMs, pixivRateLimitWaitMs } from './client'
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
import { markPixivWorksLocal, resolveDeviceId, upsertPixivWork } from './store'
import { sleepAbortable } from '@picturex/core/utils'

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
/** 详情预取默认的并发通道数（均衡档）；再高容易触发上游风控。 */
const PREFETCH_LANES = 2

const DEFAULT_LIMIT = 100

/**
 * 连续上游请求失败的告警间隔（毫秒）。
 *
 * 同步任务不再因为连续失败提前收尾：限流与风控都会自然恢复，
 * 收尾只会让用户看到「跑到一半停了」。这里只按间隔写一条告警，
 * 让日志能看出上游正在抖动，任务本身继续退避重试。
 */
const CONSECUTIVE_FAILURE_WARN_INTERVAL_MS = 120_000

/** 连续失败退避的基数（毫秒）。 */
const FAILURE_BACKOFF_BASE_MS = 200

/** 连续失败退避的上限（毫秒）：退避到该值后保持，直到上游恢复；不再无限拉长。 */
const FAILURE_BACKOFF_MAX_MS = 5_000

/** 同步限流等待的最小单次时长（毫秒）：错误没带 Retry-After 时也不能忙等。 */
const RATE_LIMIT_MIN_WAIT_MS = 1_000

/** 同步限流等待的单次上限（毫秒）：分段睡才能持续刷新进度并响应取消。 */
const RATE_LIMIT_MAX_SLICE_MS = 60_000

/**
 * 计算连续上游失败的退避时长。
 *
 * 指数增长并封顶，避免瞬时抖动时高速空转上游，也不会让单条失败等待过久。
 *
 * @param failures 当前连续失败次数
 * @returns 退避毫秒数
 */
function consecutiveFailureBackoffMs(failures: number): number {
    const exponential = FAILURE_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1)
    return Math.min(FAILURE_BACKOFF_MAX_MS, exponential)
}

/**
 * 判断错误是否表示 Pixiv 认证失效。
 *
 * 401/403 由客户端统一映射为 UNAUTHORIZED；它不是可重试的上游连续失败，
 * 必须直接让任务失败并提示重新登录，而不是计入熔断。
 *
 * @param error 捕获的错误
 * @returns 认证失效时返回 true
 */
function isAuthFailure(error: unknown): boolean {
    return error instanceof AppError && error.code === 'UNAUTHORIZED'
}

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
    /**
     * 是否并发预取本批作品的详情，默认 false。
     *
     * 串行请求 2 万件作品要十几个小时；并发通道能把整轮压到数小时以内。仅在插件
     * 任务入口开启：单条补抓、测试与交互路径保持逐条请求的确定性语义。
     */
    readonly prefetchDetails?: boolean
    /** 预取并发通道数，省略时用默认值（2） */
    readonly prefetchLanes?: number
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
    /** 暂停等待：任务被暂停时在这里挂起，恢复后继续，不再推进进度 */
    readonly waitIfPaused?: () => Promise<void>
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
    /** 注入当前时间（毫秒），仅用于连续失败时间窗；省略时使用 Date.now */
    readonly now?: () => number
    /**
     * 注入限流等待实现，返回是否完整等待完成。
     *
     * 仅用于测试缩短等待；省略时使用 {@link sleepAbortable}，真实同步必须能被取消。
     */
    readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>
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
    /** 同一段上游连续失败超时、本轮提前收尾并保留游标时为 true */
    readonly truncated?: boolean
    /** 提前收尾的原因；限流已改为等待后继续，`rate-limit` 仅保留类型兼容 */
    readonly truncatedReason?: 'rate-limit' | 'consecutive-failures'
    /** 本轮实际处理（走完同步分支）的资产数；仅提前收尾时输出，用于任务进度停在真实位置 */
    readonly processed?: number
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
 * 翻批只使用单向下行游标（`added_at DESC, seq DESC` 之后的行），不再用不断增长的
 * 序号列表拼 `NOT IN`，因此批次查询的参数数量恒定，游标之后就是尚未处理的完整队列。
 *
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时不过滤
 * @param cursor 单向下行游标，省略时从头开始
 * @param refreshStale 是否把过期缓存重新纳入队列
 * @returns SQL 条件与绑定参数（不含 limit）
 */
function pendingWhere(
    albumId: string,
    seqs: readonly number[] | undefined,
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
    if (cursor) {
        // 只取比游标更旧的行：中断前已处理过的前缀不再重扫。
        conditions.push('(added_at < ? OR (added_at = ? AND seq < ?))')
        params.push(cursor.addedAt, cursor.addedAt, cursor.seq)
    }
    return { clause: conditions.join(' AND '), params }
}

/**
 * 查询游标之后待同步的资产。
 *
 * 每批只按 `(added_at, seq)` 游标取下一段，参数数量恒定；不在 JS 侧做作品级去重，
 * 同一作品的多分P 会在同一轮里按顺序逐条处理，详情仍由本轮的 `details` Map 复用。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时不过滤
 * @param limit 单批最大返回数量
 * @param cursor 单向下行游标，省略时从头开始
 * @param refreshStale 是否把过期缓存重新纳入队列
 * @returns 待关联资产行，按添加时间倒序
 */
function listPendingAssets(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
    limit: number,
    cursor?: PixivSyncCursor | null,
    refreshStale = false,
): PendingAssetRow[] {
    const { clause, params } = pendingWhere(albumId, seqs, cursor, refreshStale)
    return database
        .prepare(
            `SELECT seq, filename, storage_key, added_at FROM assets
             WHERE ${clause}
             ORDER BY added_at DESC, seq DESC LIMIT ?`,
        )
        .all(...params, limit) as unknown as PendingAssetRow[]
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
 * 统计本轮剩余待同步资产总数。
 *
 * 只在任务开始时调用一次，并把恢复游标带进 SQL；批次之间不再重复执行带多个
 * `json_valid` / `EXISTS` 子查询的全表 COUNT，避免同步越跑越慢。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时不过滤
 * @param cursor 单向下行游标，省略时从头统计
 * @param refreshStale 是否把过期缓存重新纳入队列
 * @returns 待同步资产数
 */
function countPendingAssets(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
    cursor?: PixivSyncCursor | null,
    refreshStale = false,
): number {
    const { clause, params } = pendingWhere(albumId, seqs, cursor, refreshStale)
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
 * 同步任务被限流后等待上游冷却结束。
 *
 * 交互路由保持快速失败；同步任务在后台继续，因此这里不能像路由那样直接放弃。
 * 每次等待取 Retry-After、进程级冷却剩余与最小值的最大者，再按单次上限分段睡，
 * 既让任务中心持续看到「限流等待」，也不会因一次长睡把取消拖到冷却结束之后。
 *
 * @param options 同步选项
 * @param error 捕获的限流错误
 * @param done 已处理资产数
 * @param total 本轮待处理资产总数
 * @returns 完整等到冷却结束返回 true；期间被取消返回 false
 */
async function waitForRateLimitRecovery(
    options: PixivSyncOptions,
    error: unknown,
    done: number,
    total: number,
): Promise<boolean> {
    const sleepImpl = options.sleep ?? sleepAbortable
    for (;;) {
        if (isAborted(options.signal)) {
            return false
        }
        const remaining = Math.max(
            pixivRateLimitWaitMs(error),
            pixivRateLimitRemainingMs(),
            RATE_LIMIT_MIN_WAIT_MS,
        )
        const slice = Math.min(remaining, RATE_LIMIT_MAX_SLICE_MS)
        options.onProgress?.({
            done,
            total,
            current: `限流等待 ${Math.ceil(slice / 1000)}s`,
        })
        options.logger?.warn('Pixiv 同步被限流，等待后继续', {
            waitMs: slice,
        })
        const completed = await sleepImpl(slice, options.signal)
        if (!completed || isAborted(options.signal)) {
            return false
        }
        // 单次最多睡到上限：进程级冷却可能被其它任务延长，下一轮按最新剩余继续等。
        if (slice >= remaining && pixivRateLimitRemainingMs() <= 0) {
            return true
        }
    }
}

/**
 * 按文件名关联 Pixiv 插画、缓存作品信息并补全标签。
 *
 * 全量同步按 `(added_at, seq)` 单向下行游标分批推进：每批只查询游标之后的行，
 * 不维护不断增长的 `visited` 序号列表，也不在 JS 侧把同作品的分P 推迟到后续批次。
 * 游标每 20 条与每批结束时落盘，中断后下一轮直接从断点继续；本轮跑完清空游标。
 * 进度分母只在开始时用带游标的 SQL COUNT 取一次，之后仅因补页新增资产而增加。
 * 默认不再设置单次处理上限，任务会一直跑到没有待处理资产；限流与上游抖动
 * 都自动等待后继续，只有用户取消才保留断点退出。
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
    const now = options.now ?? Date.now

    const details = new Map<string, PixivIllustDetail>()
    const unavailable = new Set<string>()
    /** 本轮已请求失败的插画：同一作品其余分P 直接计失败，不再重复打上游。 */
    const failures = new Map<string, unknown>()
    /** 本轮已做过缺页检查的作品，避免同一作品的多页反复查库。 */
    const checkedPages = new Set<string>()
    /** 本轮已经尝试过自动下载的作品：同一作品多分P 只试一次。 */
    const autoDownloadChecked = new Set<string>()
    /** 整轮级的本地文件存在性缓存：同一作品多分P 只 stat 一次。 */
    const filePresence = new Map<string, boolean>()
    /** 整轮已合并过标签的资产序号；多分P 各写一次。 */
    const taggedAssets = new Set<number>()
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
    let done = 0
    let batchCount = 0
    /*
     * 只有「全量同步」（未指定序号）才写恢复游标：
     * 指定序号时用户期望的就是把这几个资产处理完，跳过前缀反而会漏。
     */
    const resumable = options.seqs === undefined
    const refreshStale = options.refreshStale === true
    /*
     * 单向下行游标是本轮唯一的翻批依据：它既用于首次查询的断点恢复，
     * 也在每批之后推进，保证同一作品的多个分P 都能在本轮按顺序处理。
     */
    let cursor = resumable ? readSyncCursor(options.database, options.albumId) : null
    let savedCursor: PixivSyncCursor | null = cursor
    if (cursor) {
        options.logger?.info('Pixiv 同步从上次中断处继续', cursor)
    }
    let total = countPendingAssets(
        options.database,
        options.albumId,
        options.seqs,
        cursor,
        refreshStale,
    )
    /**
     * 是否带断点提前收尾。
     *
     * 只有取消会保留断点；限流与连续失败都不再收尾，任务会持续退避重试。
     */
    /** 相册媒体根；undefined 表示尚未解析，null 表示相册根不可用。 */
    let albumMediaRoot: string | null | undefined
    /** 本轮因本地文件缺失而被标记的作品数，用于日志观测。 */
    let fileMissing = 0
    /** 连续上游请求失败数；任何有效结果（成功、缓存命中、缺失）都清零。 */
    let consecutiveFailures = 0
    /** 当前连续失败段的首次失败时间；计数清零时同步重置。 */
    let consecutiveFailureStartedAt = 0
    /** 重置连续失败计数与时间窗起点：缓存命中、缺失、成功写入等有效处理都走这里。 */
    const resetConsecutiveFailures = (): void => {
        consecutiveFailures = 0
        consecutiveFailureStartedAt = 0
    }
    // 任务开始就先报总数，避免界面长期停在「0 / 未知」。
    options.onProgress?.({ done, total, current: null })
    /**
     * 并发预取一批作品的详情。
     *
     * 逐资产串行请求时，两万件作品按单请求间隔要跑十几个小时，表现就是「同步卡住」。
     * 这里只负责把详情塞进本轮缓存：真正写入、计数、失败与断点语义仍由串行循环承担，
     * 因此预取失败（含限流）只需放弃，串行路径会按原有规则重试或计数。
     */
    const prefetchDetails = async (ids: readonly string[]): Promise<void> => {
        let cursor = 0
        let halted = false
        const worker = async (): Promise<void> => {
            for (;;) {
                if (halted || cursor >= ids.length) {
                    return
                }
                const id = ids[cursor]
                cursor += 1
                if (id === undefined) {
                    return
                }
                await options.waitIfPaused?.()
                if (isAborted(options.signal)) {
                    halted = true
                    return
                }
                try {
                    const upstream = await client.illustDetail(id)
                    // 作品表必须在这里就写：串行循环看到缓存命中后不再 UPSERT，
                    // 只在预取阶段写入才能保证作品行与计数都完整。
                    upsertPixivWork(options.database, upstream, Date.now())
                    fetched += 1
                    details.set(id, upstream)
                } catch (error) {
                    // 限流直接停手：让串行路径按既有逻辑等冷却，避免半批并发撞墙。
                    if (isPixivRateLimitError(error)) {
                        halted = true
                    }
                }
            }
        }
        const lanes = Math.min(
            Math.max(1, Math.trunc(options.prefetchLanes ?? PREFETCH_LANES)),
            ids.length,
        )
        await Promise.all(Array.from({ length: lanes }, worker))
    }
    batches: for (;;) {
        await options.waitIfPaused?.()
        if (options.signal?.aborted === true) {
            break
        }
        // 每批只取游标之后的一段：补页新增的资产比游标新，留到下一轮处理。
        const batch = listPendingAssets(
            options.database,
            options.albumId,
            options.seqs,
            batchSize,
            cursor,
            refreshStale,
        )
        if (batch.length === 0) {
            break
        }
        batchCount += 1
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
        // 本批需要联网的作品先并发取详情：串行请求会把两万件拖成十几个小时。
        if (options.prefetchDetails === true) {
            await prefetchDetails(
                lookupIds.filter(
                    (id) =>
                        !cachedBatch.has(id) &&
                        !details.has(id) &&
                        !unavailable.has(id) &&
                        !failures.has(id),
                ),
            )
        }
        /** 本批干净跳过的资产数（缓存完整且本地文件仍在）。 */
        let batchSkipped = 0
        /** 本批因本地文件缺失而被标记的资产数。 */
        let batchFileMissing = 0

        for (const asset of batch) {
            // 暂停检查放在进度回调之前：暂停期间 done 不再增长，恢复后才继续。
            await options.waitIfPaused?.()
            if (isAborted(options.signal)) {
                break batches
            }
            /** 提前收尾时当前资产并未完成，不把它写进恢复游标。 */
            let skipCheckpoint = false
            const parsed = parsePixivFilename(asset.filename)
            options.onProgress?.({
                done,
                total,
                current: parsed ? parsed.illustId : asset.filename,
            })
            try {
                if (!parsed) {
                    missing += 1
                    // 无法解析属于「已处理」，不是上游连续失败，必须清零计数。
                    resetConsecutiveFailures()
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
                        // 缓存命中说明上游链路不是连续失败，清零避免虚增熔断计数。
                        resetConsecutiveFailures()
                        if (albumMediaRoot === undefined) {
                            albumMediaRoot = resolveAlbumMediaRoot(
                                options.database,
                                options.albumId,
                            )
                        }
                        /** 整批跳过与打标记都以「本资产的媒体文件是否还在」为准，与旧标记无关。 */
                        const cachedPresence = filePresence.get(parsed.illustId)
                        if (cachedPresence === undefined) {
                            present = isAssetFilePresent(albumMediaRoot, asset.storage_key)
                            filePresence.set(parsed.illustId, present)
                        } else {
                            present = cachedPresence
                        }
                        // 记录在且文件在即可整批跳过；缺页补全走独立的「补全缺页原图」入口，
                        // 同步自己不按页数拦人，否则同一作品的多分P 会把队列反复拉长。
                        // 旧缺失标记不参与判定：文件已回来，标记属于过期状态，随后会被清掉。
                        const settled = present && !checkedPages.has(parsed.illustId)
                        if (settled) {
                            // 记录存在且本地文件在：整批跳过详情请求与作品表写入。
                            // 链接仍由后面的 INSERT OR IGNORE 补齐（幂等），标签沿用作品已有写入。
                            batchSkipped += 1
                            taggedAssets.add(asset.seq)
                        }
                        if (present) {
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
                            // 作品已删除属于确定结果，不是上游连续失败。
                            resetConsecutiveFailures()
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
                    let stopBatches = false
                    /** 限流等待期间被取消：当前资产未完成，安静退出而不是记为失败。 */
                    let cancelled = false
                    for (;;) {
                        if (isAborted(options.signal)) {
                            cancelled = true
                            break
                        }
                        try {
                            upstream = await client.illustDetail(parsed.illustId)
                            break
                        } catch (error) {
                            if (isPixivRateLimitError(error)) {
                                // 交互路由快速失败，同步任务则自己等到冷却结束再重试同一条详情。
                                if (
                                    !(await waitForRateLimitRecovery(options, error, done, total))
                                ) {
                                    cancelled = true
                                    break
                                }
                                continue
                            }
                            if (isAuthFailure(error)) {
                                // 认证失效不是可重试的连续失败：先保留已有断点，再直接让任务失败。
                                skipCheckpoint = true
                                if (resumable && savedCursor !== null) {
                                    saveSyncCursor(options.database, options.albumId, savedCursor)
                                }
                                throw error
                            }
                            if (!isMissingIllust(error)) {
                                failures.set(parsed.illustId, error)
                                failed += 1
                                const failedAt = now()
                                if (consecutiveFailures === 0) {
                                    consecutiveFailureStartedAt = failedAt
                                }
                                consecutiveFailures += 1
                                const elapsed = failedAt - consecutiveFailureStartedAt
                                // 不再熔断收尾：限流与风控都会自行恢复，任务持续退避重试，
                                // 只在间隔足够长时记一条告警，避免刷屏。
                                if (elapsed >= CONSECUTIVE_FAILURE_WARN_INTERVAL_MS) {
                                    options.logger?.warn('Pixiv 同步连续失败，继续退避重试', {
                                        consecutiveFailures,
                                        elapsedMs: elapsed,
                                        illustId: parsed.illustId,
                                    })
                                    consecutiveFailureStartedAt = failedAt
                                }
                                const backoff = consecutiveFailureBackoffMs(consecutiveFailures)
                                options.onProgress?.({
                                    done,
                                    total,
                                    current: `上游不稳，${Math.ceil(backoff / 1000)}s 后重试`,
                                })
                                // 用可取消的等待，避免取消后还要睡满退避。
                                await (options.sleep ?? sleepAbortable)(backoff, options.signal)
                                break
                            }
                            unavailable.add(parsed.illustId)
                            markPixivWorkMissing(options.database, parsed.illustId, Date.now())
                            missing += 1
                            // NOT_FOUND 是有效响应：重置连续失败计数。
                            resetConsecutiveFailures()
                            break
                        }
                    }
                    if (stopBatches) {
                        break batches
                    }
                    if (cancelled) {
                        // 取消时当前资产尚未完成：不推进游标，也不写失败统计。
                        skipCheckpoint = true
                        break batches
                    }
                    if (!upstream) {
                        continue
                    }
                    details.set(parsed.illustId, upstream)
                    upsertPixivWork(options.database, upstream, Date.now())
                    fetched += 1
                    detail = upstream
                    resetConsecutiveFailures()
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
                    markPixivWorksLocal(options.database, [parsed.illustId], Date.now())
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
                            /*
                             * 补页会新增本轮开始 COUNT 时还不存在的资产；它们已经由下载路径
                             * 写入链接与标签，等同于已完成，因此同步抬高分母与已完成数，
                             * 保证 done <= total 且任务结束时进度能到 100%。
                             */
                            total += pages.downloaded
                            done += pages.downloaded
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
                 * 游标每处理完一条就更新，每 20 条落盘一次：中断最多丢 20 条进度。
                 * 取消或连续失败提前收尾时当前条目未完成，保留上一条游标，下次仍会重试它。
                 */
                if (resumable && !skipCheckpoint) {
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
        if (batchSkipped > 0) {
            // 整批跳过说明本地缓存可用，上游链路本身没有连续失败。
            resetConsecutiveFailures()
        }
        if (batchSkipped + batchFileMissing > 0) {
            options.logger?.info('Pixiv 同步本地缓存批量命中', {
                skipped: batchSkipped,
                fileMissing: batchFileMissing,
            })
        }
        /*
         * 整批处理完才把游标推进到最旧一行并落盘；中途取消或提前收尾时走上面的
         * 逐条游标，不会被这一批里尚未处理的行带过头。
         */
        const oldest = batch[batch.length - 1]
        if (oldest) {
            savedCursor = { addedAt: oldest.added_at, seq: oldest.seq }
            cursor = savedCursor
            if (resumable) {
                saveSyncCursor(options.database, options.albumId, savedCursor)
            }
        }
        // 作者 ID 回填整轮只做一次（见循环后）；批次很多时每 10 批顺带刷新一次，
        // 避免几万资产的相册一直等到最后才让作者列表可用。
        if (batchCount % 10 === 0) {
            authorsLinked += linkAuthorIdsBestEffort(options.database, options.logger)
        }
    }

    if (resumable) {
        if (isAborted(options.signal)) {
            // 半途停下：保留游标，下次从这里继续。
            if (savedCursor !== null) {
                saveSyncCursor(options.database, options.albumId, savedCursor)
            }
        } else {
            // 整轮扫完：清掉游标，让下次从头重试本轮失败的条目。
            clearSyncCursor(options.database, options.albumId)
        }
    }
    // 标签只写进了 app.db，相册索引要在这轮结束后统一落一次；漏掉这一步时
    // app.db 一旦重建，同步得到的标签会整批丢失。计数同理。
    syncAlbumTags(options.database, options.albumId)
    syncAlbumMeta(options.database, options.albumId)
    // 整轮结束统一按昵称唯一匹配补一次作者 ID；失败只记日志，不中断同步。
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
    markPixivWorksLocal(options.database, [parsed.illustId], fetchedAt)
    // 标签按资产合并写入：只补上游标签，保留用户手打与 AI 标签。
    mergeAssetTags(options.database, options.albumId, options.seq, collectAssetTagNames(detail))
    savePixivCredentials(options.dataDir, { ...credentials, lastSyncAt: fetchedAt })

    const work = readAssetPixivWork(options.database, options.albumId, options.seq)
    if (!work) {
        throw new AppError('INTERNAL', 'Pixiv 作品写入后无法读取')
    }
    return work
}
