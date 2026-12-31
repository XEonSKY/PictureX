import {
    AppError,
    type EngineEvent,
    type Router,
    type TaskSummary,
} from '../../../renderer/contracts'
import { signMediaUrl } from '../../../renderer/contracts/signing'
import { thumbLargeSize } from '../../../renderer/contracts/thumbnail-sizes'
import type { AppDatabase } from '../../data/database'

import type { TaskCenter } from '../../data/jobs'
import { getSettingsStore } from '../../data/settings'
import { createFailureThrottle } from '../../data/net/log-throttle'
import { createPixivImageCache } from './image-cache'
import { pixivPaceProfile } from './pace'
import { refreshMissingPixivTagCovers, syncPixivProfileImages } from './profile-images'
import { bumpPixivDataRevision } from './query-version'
import { bindLocalMatchCore, localIllustIds, localPagesOf } from './local-match'
import { upsertPixivWork } from './store'
import { readPixivSyncCounts } from './works'
import { readPixivStatus } from './status'
import { isPixivRateLimitError, PixivClient } from './client'
import { ensurePixivCredentials, readPixivCredentials } from './credentials'
import { configurePixivConnection, describePixivRequestRoute, pixivFetch } from './pixiv-connection'
import { configurePixivLanguage } from './headers'
import { configurePixivOnlineCache } from './online-cache'
import { registerPixivRoutes } from './route/pixiv.route.ts'
import { dirname, join } from 'node:path'
import { openSqliteDatabase } from '../../data/database/sqlite'
import {
    pixivDatabaseSchemaSql,
    pixivDatabaseSchemaVersion,
} from '../../data/database/pixiv-schema'
import { attachPixivAppViews } from './database-views'
import type { QueryPool } from '../../query/query-pool'
/** 媒体签名有效期：7 天，与引擎媒体地址一致。 */
const mediaUrlTtl = 7 * 24 * 60 * 60 * 1000

/**
 * 进程内共享的 Pixiv 客户端。
 *
 * 拆成两条通道：
 * - `interactive`：页面在线读取（首页、推荐流、作者/标签作品等）。用户正在等待结果，
 *   串行预约请求时间槽会让多个并发的首页请求排到数秒后才发出，表现为「加载一直卡着」，
 *   因此这条通道不叠加同步节奏；全局 429 冷却与自适应退避仍然生效。
 * - `background`：后台补图/资料刷新等任务，沿用设置里的同步节奏，避免批量请求打满上游。
 *
 * 每个数据目录、每条通道只保留一个实例，访问令牌随凭据续期就地更新。
 */
/** 后台任务通道标记，用于与交互式读取区分。 */
type PixivClientLane = 'interactive' | 'background'

/** 通道 → 数据目录 → 客户端实例。 */
const clientLanes: Record<PixivClientLane, Map<string, Promise<PixivClient>>> = {
    interactive: new Map(),
    background: new Map(),
}

/**
 * 取得带自动续期的 Pixiv 客户端。
 *
 * @param dataDir 数据目录
 * @returns Pixiv 客户端（同一数据目录始终是同一个实例）
 * @throws {AppError} 未登录或令牌失效时抛出
 */
async function pixivClientFor(
    dataDir: string,
    lane: PixivClientLane = 'interactive',
): Promise<PixivClient> {
    const laneClients = clientLanes[lane]
    const existing = laneClients.get(dataDir)
    if (existing) {
        try {
            return await existing
        } catch {
            // 首次构造失败（未登录）时清掉缓存，登录后重新构造。
            laneClients.delete(dataDir)
        }
    }
    const created = (async (): Promise<PixivClient> => {
        const credentials = await ensurePixivCredentials(dataDir)
        // 交互通道即时发出；后台通道的节奏由同步设置决定。
        const pace =
            lane === 'background'
                ? pixivPaceProfile(
                      getSettingsStore(dataDir).get('pixiv.syncPace') as string | undefined,
                  )
                : { minIntervalMs: 0, jitterMs: 0 }
        return new PixivClient({
            minIntervalMs: pace.minIntervalMs,
            jitterMs: pace.jitterMs,
            accessToken: credentials.accessToken,
            userId: credentials.userId ?? null,
            // 凭据续期可能补齐 userId：每次请求时按磁盘最新值解析，避免客户端长期持有旧空值。
            userIdProvider: () => readPixivCredentials(dataDir)?.userId ?? null,
            onUnauthorized: async () => {
                const renewed = await ensurePixivCredentials(dataDir, { forceRefresh: true })
                // 续期可能补齐了 user_id：原地更新，客户端实例保持不变。
                return renewed.accessToken
            },
        })
    })()
    laneClients.set(dataDir, created)
    return created
}

/**
 * 释放客户端实例；模块卸载或退出登录后重新构造，避免携带旧令牌。
 *
 * @param dataDir 数据目录
 * @returns 无
 */
function resetPixivClient(dataDir: string): void {
    clientLanes.interactive.delete(dataDir)
    clientLanes.background.delete(dataDir)
}

/** Pixiv 模块日志接口。 */
interface PixivLogger {
    /** 调试日志 */
    debug: (message: string, meta?: unknown) => void
    /** 普通日志 */
    info: (message: string, meta?: unknown) => void
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
    /** 错误日志 */
    error: (message: string, meta?: unknown) => void
}

/**
 * Pixiv 引擎模块上下文。
 *
 * 引擎在创建时显式注入所需能力；相册删除 / 解除关联由引擎通过回调转发，
 * 不再有全局事件总线。载荷只传相册 ID。
 */
export interface PixivModuleContext {
    /** 数据目录 */
    readonly dataDir: string
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎路由器 */
    readonly router: Router
    /** 任务中心 */
    readonly taskCenter: TaskCenter
    /** 媒体签名密钥 */
    readonly mediaSecret: string
    /** 同进程只读查询池；省略时路由直接内联查询（测试） */
    readonly queryPool?: QueryPool
    /** 日志 */
    readonly logger: PixivLogger
    /**
     * 向渲染层推送事件。
     *
     * @param event 引擎事件
     * @returns 无
     */
    emit: (event: EngineEvent) => void
    /**
     * 登记 Pixiv 自有任务类型的重启逻辑。
     *
     * @param type 任务类型
     * @param launcher 重启函数；返回后由任务中心继续跟踪状态
     * @returns 取消登记函数
     */
    registerTaskLauncher: (type: string, launcher: (task: TaskSummary) => void) => () => void
    /**
     * 订阅相册删除事件。
     *
     * @param handler 相册删除回调，载荷为相册 ID
     * @returns 取消订阅函数
     */
    onAlbumDeleted: (handler: (albumId: number) => void) => () => void
    /**
     * 订阅相册解除关联事件。
     *
     * @param handler 相册解除关联回调，载荷为相册 ID
     * @returns 取消订阅函数
     */
    onAlbumUnlinked: (handler: (albumId: number) => void) => () => void
    /** 下载写入相册资产后通知图库刷新。 */
    onAssetsWritten?: (albumId: number, seqs: readonly number[]) => void
}

/**
 * 判断同步队列错误是否属于终态：作品已删除/无权访问（404、403 permission）或参数被上游拒绝（400）。
 * 这类错误重试不会成功，继续重试只会让「待同步」数量长期不降。
 *
 * @param error 捕获的错误
 * @returns 终态时为 true
 */
function isTerminalPixivQueueError(error: unknown): boolean {
    return error instanceof AppError && (error.code === 'NOT_FOUND' || error.code === 'BAD_REQUEST')
}

/**
 * 注册 Pixiv 引擎模块。
 *
 * 生命周期与内核一致：登记 Pixiv 数据表、路由与任务重启器，订阅相册删除 / 解绑清理。
 * 引擎不再把 Pixiv 当作外部模块热装载，而是启动即注册，是否可用由设置在各入口判定。
 *
 * @param context 引擎注入的模块上下文
 * @returns 释放函数：撤销全部订阅与登记
 */
export function registerPixivModule(context: PixivModuleContext): () => void {
    const {
        dataDir,
        database: coreDatabase,
        router,
        taskCenter,
        mediaSecret,
        queryPool,
        logger,
        emit,
        onAlbumDeleted,
        onAlbumUnlinked,
        onAssetsWritten,
    } = context

    const effects: (() => void)[] = []

    const pixivConnection = openSqliteDatabase(join(dirname(coreDatabase.path), 'pixiv.db'), {
        schema: pixivDatabaseSchemaSql,
        schemaVersion: pixivDatabaseSchemaVersion,
        foreignKeys: false,
    })
    attachPixivAppViews(pixivConnection.handle, coreDatabase.path)

    const rawPrepare = pixivConnection.prepare
    const database: AppDatabase = {
        handle: pixivConnection.handle,
        path: coreDatabase.path,
        prepare: (sql) => {
            if (/^\s*(INSERT|REPLACE|UPDATE|DELETE)\b/i.test(sql)) {
                const statement = rawPrepare(sql)
                return {
                    run: (...args: unknown[]) => {
                        const result = statement.run(...(args as never[]))
                        // 未命中任何行的 INSERT OR IGNORE / UPDATE 不改变数据，不应让聚合缓存整体失效。
                        if (Number(result.changes) > 0) {
                            bumpPixivDataRevision()
                        }
                        return result
                    },
                    get: (...args: unknown[]) => statement.get(...(args as never[])),
                    all: (...args: unknown[]) => statement.all(...(args as never[])),
                } as unknown as ReturnType<typeof rawPrepare>
            }
            return rawPrepare(sql)
        },
        transaction: pixivConnection.transaction,
        close: () => pixivConnection.close(),
    }
    bindLocalMatchCore(database, coreDatabase)

    /**
     * 为上游已删除/不可见的作品写入最小本地资料行。
     *
     * 本地相册仍保留原图；若不落行，Pixiv 作品库、查看器详情与同步统计都会把它当成缺失。
     * 行状态标记 missing，界面提示「已删除或不可见」，但本地页、封面与详情仍可正常读取。
     *
     * @param illustId 作品 ID
     * @returns 无
     */
    function recordMissingWork(illustId: string): void {
        const existing = database
            .prepare('SELECT 1 AS found FROM main.pixiv_illusts WHERE illust_id = ?')
            .get(illustId)
        if (existing !== undefined) {
            return
        }
        let pageCount = 1
        for (const pageIndex of localPagesOf(database, illustId).keys()) {
            pageCount = Math.max(pageCount, pageIndex + 1)
        }
        const nowSec = Math.floor(Date.now() / 1000)
        database
            .prepare(
                `INSERT OR IGNORE INTO main.pixiv_illusts (
                    illust_id, title, user_name, user_id, page_count, thumb_url, fetched_at,
                    status, updated_at, illust_type, create_date, width, height, x_restrict,
                    sanity_level, stats_json, description, origin, has_local_ever,
                    local_first_seen_at, local_last_seen_at
                 ) VALUES (?, '', '', NULL, ?, NULL, ?, 'missing', ?, 'illust', NULL, NULL,
                    NULL, 0, 1, '{}', '', 'local', 1, ?, ?)`,
            )
            .run(illustId, pageCount, nowSec, nowSec, nowSec, nowSec)
    }

    const settingsStore = getSettingsStore(dataDir)
    configurePixivConnection(settingsStore.get('pixiv.connection'))
    configurePixivLanguage(settingsStore.get('appearance.language'))
    configurePixivOnlineCache(dataDir)
    logger.info(`Pixiv request proxy: ${describePixivRequestRoute()}`)
    const unsubscribeSettings = settingsStore.subscribe((settings, changed) => {
        if (changed.some((path) => path.startsWith('network.') || path.startsWith('pixiv.'))) {
            configurePixivConnection(settings.pixivConnection)
        }
        if (changed.includes('appearance.language')) {
            configurePixivLanguage(settings.language)
        }
        if (changed.includes('pixiv.syncPaused')) {
            emitPixivSync(pixivQueueRunning)
            // 恢复同步时不必等下一次轮询，立刻接着处理队列。
            if (!isSyncPaused()) {
                scheduleSyncKick(0)
            }
        }
        if (changed.includes('pixiv.syncPace')) {
            // 节奏档位决定客户端限速与并发：重建后台通道，下一次请求按新档位放行。
            clientLanes.background.delete(dataDir)
            scheduleSyncKick(0)
        }
    })
    effects.push(() => unsubscribeSettings)

    const pixivImageCache = createPixivImageCache({
        dataDir,
        // 每次取图按当前连接方式解析 fetch：注册时固定 `pixivFetch()` 会让运行期切换代理/镜像不生效（PIX-10）。
        fetchFactory: () => pixivFetch(),
        imageHost: () => settingsStore.get('pixiv.imageHost'),
        events: (event) => {
            emit(event)
        },
        onError: (error) => {
            logger.debug('Pixiv image index flush failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        },
    })

    /** 引擎事件序号；pixiv.refresh 与 pixiv.image 共用单调递增序。 */
    let refreshEventSeq = 0
    /** Pixiv 同步进度事件序号。 */
    let syncEventSeq = 0
    /** 后台同步批次是否正在执行。 */
    let pixivQueueRunning = false
    /** 同步唤醒定时器；已有排队时复用。 */
    let syncKickTimer: ReturnType<typeof setTimeout> | null = null
    /** 限流冷却截止时间（毫秒）；冷却期间跳过同步请求。 */
    let syncCooldownUntil = 0

    /**
     * 尽快唤醒一次后台同步队列检查。
     *
     * @param delayMs 延迟毫秒
     * @returns 无
     */
    function scheduleSyncKick(delayMs: number): void {
        if (syncKickTimer !== null) {
            return
        }
        syncKickTimer = setTimeout(
            () => {
                syncKickTimer = null
                void drainPixivQueue()
            },
            Math.max(0, delayMs),
        )
        syncKickTimer.unref?.()
    }

    /**
     * 判断用户是否暂停了后台 Pixiv 同步。
     *
     * @returns 已暂停时为 true
     */
    function isSyncPaused(): boolean {
        return getSettingsStore(dataDir).get('pixiv.syncPaused') === true
    }

    /**
     * 广播 Pixiv 本地资料同步进度快照。
     *
     * @param active 当前批次是否仍在执行
     * @param stats 可选的增量快照；省略时重新读取本地进度
     * @returns 无
     */
    function emitPixivSync(
        active: boolean,
        stats?: {
            readonly total: number
            readonly linked: number
            readonly pending: number
            readonly failed: number
        },
    ): void {
        const snapshot = stats ?? readPixivSyncCounts(database)
        syncEventSeq += 1
        emit({
            type: 'pixiv.sync',
            seq: syncEventSeq,
            total: snapshot.total,
            linked: snapshot.linked,
            pending: snapshot.pending,
            failed: snapshot.failed,
            active,
            paused: isSyncPaused(),
            at: Date.now(),
        })
    }

    /**
     * 广播 Pixiv 本地数据变化，让渲染层重读对应列表。
     *
     * @param reason 变化原因
     * @param albumId 相关相册；与相册无关时为 null
     * @param scope 刷新范围；作品资料首次入库只推进作品库代次，避免重算作者/标签聚合
     * @returns 无
     */
    function emitPixivRefresh(
        reason: string,
        albumId: number | null,
        scope: 'works' | 'all' = 'all',
    ): void {
        refreshEventSeq += 1
        emit({
            type: 'pixiv.refresh',
            seq: refreshEventSeq,
            scope,
            albumId,
            reason,
            at: Date.now(),
        })
    }

    /** 作者头像/标签推荐图的后台补图是否在途，避免重复起轮询。 */
    let syncingProfileImages = false

    /**
     * 静默把已记录的头像与标签推荐图落到本地缓存。
     *
     * 只在服务可用时运行；失败不影响页面，下次启动或同步后重试。
     *
     * @returns 无
     */
    function syncProfileImages(): void {
        if (syncingProfileImages) {
            return
        }
        syncingProfileImages = true
        void syncPixivProfileImages({
            database,
            cache: pixivImageCache,
        })
            .then(async () => {
                try {
                    const client = await pixivClientFor(dataDir, 'background')
                    await refreshMissingPixivTagCovers({
                        database,
                        client,
                        cache: pixivImageCache,
                    })
                } catch {
                    // 未登录或上游不可用时只保留已缓存的图片。
                }
            })
            .catch((error: unknown) => {
                logger.debug('Pixiv avatar/tag image sync failed', {
                    error: error instanceof Error ? error.message : String(error),
                })
            })
            .finally(() => {
                syncingProfileImages = false
            })
    }

    // 凭据解密与补图延后到启动稳定后：不在引擎创建路径触发 DPAPI，也不抢首屏 I/O。
    const startupImageSyncTimer = setTimeout(() => {
        if (readPixivStatus(dataDir).configured) {
            syncProfileImages()
        }
    }, 8_000)
    startupImageSyncTimer.unref?.()
    effects.push(() => () => clearTimeout(startupImageSyncTimer))
    effects.push(() => () => {
        resetPixivClient(dataDir)
    })

    // 同一资产在进程内复用同一签名地址，渲染层才能命中磁盘缓存。
    const coverUrlCache = new Map<string, { url: string; expiresAt: number }>()
    /** 封面用第一条本地资产的 1200 档大图签名地址；缺失档位由引擎就近回退。 */
    const pixivCoverUrl = (albumId: number, seq: number): string | null => {
        const key = `${albumId}:${String(seq)}`
        const now = Date.now()
        const cached = coverUrlCache.get(key)
        if (cached && cached.expiresAt > now) {
            return cached.url
        }
        const url = signMediaUrl(
            mediaSecret,
            { kind: 'thumb', albumId, seq, size: thumbLargeSize },
            mediaUrlTtl,
        )
        coverUrlCache.set(key, { url, expiresAt: now + mediaUrlTtl })
        return url
    }

    /**
     * 校验图片代理地址只指向 Pixiv 自有域名。
     *
     * @param raw 原始地址
     * @returns 规范化后的地址
     * @throws {AppError} 协议或域名不被允许时抛出
     */
    const assertPixivImageUrl = (raw: string): string => {
        let url: URL
        try {
            url = new URL(raw)
        } catch {
            throw new AppError('BAD_REQUEST', '图片地址非法')
        }
        if (url.protocol !== 'https:') {
            throw new AppError('BAD_REQUEST', '仅支持 https 图片地址')
        }
        if (!/(^|\.)(pximg\.net|pixiv\.net)$/i.test(url.hostname)) {
            throw new AppError('BAD_REQUEST', '仅允许 Pixiv 图片域名')
        }
        return url.toString()
    }

    /**
     * 关注/粉丝列表共用同一套分页映射。
     *
     * @param page 客户端返回的用户分页
     * @returns 契约分页
     */
    const toUserPage = (page: {
        users: readonly {
            userId: string
            userName: string
            account: string
            avatarUrl: string | null
            following: boolean
        }[]
        nextOffset: number | null
    }) => ({
        items: page.users
            .filter((user) => user.userId !== '')
            .map((user) => ({
                userId: user.userId,
                userName: user.userName,
                account: user.account,
                avatarUrl: user.avatarUrl,
                following: user.following,
            })),
        nextCursor: page.nextOffset === null ? null : String(page.nextOffset),
    })

    /**
     * 解析用户列表游标。
     *
     * @param cursor 原始游标
     * @returns 偏移；非法时回到 0
     */
    const userOffset = (cursor: string | undefined): number => {
        const value = Number(cursor ?? 0)
        return Number.isInteger(value) && value >= 0 ? value : 0
    }

    const unsubscribeDeleted = onAlbumDeleted((albumId) => {
        emitPixivRefresh('album.deleted', albumId)
    })
    effects.push(() => unsubscribeDeleted)
    const unsubscribeUnlinked = onAlbumUnlinked((albumId) => {
        emitPixivRefresh('album.unlinked', albumId)
    })
    effects.push(() => unsubscribeUnlinked)

    registerPixivRoutes(router, {
        options: { dataDir },
        logger,
        database,
        taskCenter,
        pixivCoverUrl,
        onWorkIngested: () => emitPixivRefresh('work.ingested', null, 'works'),
        ...(onAssetsWritten ? { onAssetsWritten } : {}),
        onPixivSyncKick: () => scheduleSyncKick(0),
        assertPixivImageUrl,
        pixivImageCache,
        mediaSecret,
        queryPool,
        imageFailureThrottle: createFailureThrottle(60_000),
        requirePixivClient: () => pixivClientFor(dataDir),
        resetPixivClient: () => resetPixivClient(dataDir),
        toUserPage,
        userOffset,
    })
    logger.info('Pixiv routes registered')
    // 相册自动扫描登记到 pixiv_sync_queue 的缺失作品：后台按限速拉取详情并写入 pixiv.db。
    /** 单批同步的作品数：整批处理完立即续下一批，不再每个轮询周期只处理 5 条。 */
    const SYNC_BATCH_SIZE = 20
    /** 本地缺口回填只做一次，避免每个轮询周期重扫相册。 */
    let queueBackfilled = false

    /**
     * 把本地相册里缺失详情、却不在队列中的作品补登记到同步队列。
     *
     * 旧版本或异常中断可能漏登记；不补齐的话同步卡片会一直显示「待同步」但队列为空，
     * 用户看到的就是状态不明。
     *
     * @returns 无
     */
    function backfillSyncQueue(): void {
        if (queueBackfilled) {
            return
        }
        queueBackfilled = true
        try {
            const ids = [...localIllustIds(database)]
            if (ids.length === 0) {
                return
            }
            const queued = new Set(
                (
                    database.prepare('SELECT illust_id FROM pixiv_sync_queue').all() as {
                        illust_id: string
                    }[]
                ).map((row) => row.illust_id),
            )
            const known = new Set<string>()
            for (let start = 0; start < ids.length; start += 200) {
                const chunk = ids.slice(start, start + 200)
                const placeholders = chunk.map(() => '?').join(', ')
                const rows = database
                    .prepare(
                        `SELECT illust_id FROM main.pixiv_illusts WHERE illust_id IN (${placeholders})`,
                    )
                    .all(...chunk) as { illust_id: string }[]
                for (const row of rows) {
                    known.add(row.illust_id)
                }
            }
            const missing = ids.filter((id) => !queued.has(id) && !known.has(id))
            if (missing.length === 0) {
                return
            }
            const nowSec = Math.floor(Date.now() / 1000)
            const insert = database.prepare(
                'INSERT OR IGNORE INTO pixiv_sync_queue (illust_id, requested_at) VALUES (?, ?)',
            )
            database.transaction(() => {
                for (const id of missing) {
                    insert.run(id, nowSec)
                }
            })
        } catch (error) {
            logger.warn('Pixiv sync queue backfill failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    async function drainPixivQueue(): Promise<void> {
        if (pixivQueueRunning || isSyncPaused()) {
            return
        }
        if (Date.now() < syncCooldownUntil) {
            scheduleSyncKick(syncCooldownUntil - Date.now() + 200)
            return
        }
        const status = readPixivStatus(dataDir)
        if (!status.configured || !status.loggedIn) {
            return
        }
        backfillSyncQueue()
        const hasDue = database
            .prepare('SELECT 1 AS due FROM pixiv_sync_queue WHERE next_retry_at <= ? LIMIT 1')
            .get(Math.floor(Date.now() / 1000))
        if (hasDue === undefined) {
            return
        }
        pixivQueueRunning = true
        let stats = readPixivSyncCounts(database)
        let ingested = false
        emitPixivSync(true, stats)
        try {
            const client = await pixivClientFor(dataDir, 'background')
            // 并发通道数跟同步节奏走；客户端自身负责串行预约请求时间槽，不会突破限速。
            const lanes = Math.max(
                1,
                pixivPaceProfile(getSettingsStore(dataDir).get('pixiv.syncPace')).lanes,
            )
            let halted = false
            while (!halted && !isSyncPaused()) {
                const batch = database
                    .prepare(
                        `SELECT illust_id, attempts FROM pixiv_sync_queue
                         WHERE next_retry_at <= ?
                         ORDER BY requested_at ASC LIMIT ?`,
                    )
                    .all(Math.floor(Date.now() / 1000), SYNC_BATCH_SIZE) as {
                    illust_id: string
                    attempts: number
                }[]
                if (batch.length === 0) {
                    break
                }
                let cursor = 0
                const worker = async (): Promise<void> => {
                    for (;;) {
                        if (halted || isSyncPaused()) {
                            return
                        }
                        const row = batch[cursor]
                        cursor += 1
                        if (!row) {
                            return
                        }
                        try {
                            const detail = await client.illustDetail(row.illust_id)
                            upsertPixivWork(database, detail, Date.now())
                            database
                                .prepare('DELETE FROM pixiv_sync_queue WHERE illust_id = ?')
                                .run(row.illust_id)
                            stats = {
                                total: stats.total,
                                linked: Math.min(stats.total, stats.linked + 1),
                                pending: Math.max(0, stats.pending - 1),
                                failed:
                                    Number(row.attempts) > 0
                                        ? Math.max(0, stats.failed - 1)
                                        : stats.failed,
                            }
                            ingested = true
                        } catch (error) {
                            const message =
                                error instanceof Error ? error.message.slice(0, 300) : String(error)
                            if (isPixivRateLimitError(error)) {
                                // 限流时整批停下，不计惩罚次数：冷却结束后原队列继续。
                                halted = true
                                const waitMs = Math.max(30_000, client.rateLimitRemainingMs())
                                syncCooldownUntil = Date.now() + waitMs
                                logger.warn('Pixiv sync paused by rate limit', { waitMs })
                                return
                            }
                            if (isTerminalPixivQueueError(error)) {
                                // 作品已删除/无权访问或参数被拒：重试永远不会成功。
                                // 补一条 missing 本地资料行再移出队列，本地图片仍可在作品库与详情中查看，
                                // 只是标记为上游不可见，不再无限重试。
                                const wasFailed = Number(row.attempts) > 0
                                recordMissingWork(row.illust_id)
                                database
                                    .prepare('DELETE FROM pixiv_sync_queue WHERE illust_id = ?')
                                    .run(row.illust_id)
                                stats = {
                                    total: stats.total,
                                    linked: Math.min(stats.total, stats.linked + 1),
                                    pending: Math.max(0, stats.pending - 1),
                                    failed: wasFailed
                                        ? Math.max(0, stats.failed - 1)
                                        : stats.failed,
                                }
                                ingested = true
                            } else if (error instanceof AppError && error.code === 'UNAUTHORIZED') {
                                // 登录失效是全局问题：停下本轮，不把每个作品都记成失败。
                                halted = true
                                logger.warn('Pixiv sync halted: authorization required')
                                return
                            } else {
                                const attempts = Number(row.attempts) + 1
                                if (attempts === 1) {
                                    stats = { ...stats, failed: stats.failed + 1 }
                                }
                                const delaySec = Math.min(3600, 60 * 2 ** Math.min(attempts, 6))
                                database
                                    .prepare(
                                        `UPDATE pixiv_sync_queue
                                         SET attempts = ?, next_retry_at = ?, last_error = ?
                                         WHERE illust_id = ?`,
                                    )
                                    .run(
                                        attempts,
                                        Math.floor(Date.now() / 1000) + delaySec,
                                        message,
                                        row.illust_id,
                                    )
                            }
                        }
                        emitPixivSync(true, stats)
                    }
                }
                await Promise.all(
                    Array.from({ length: Math.min(lanes, batch.length) }, () => worker()),
                )
            }
        } catch (error) {
            logger.warn('Pixiv sync queue failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        } finally {
            pixivQueueRunning = false
            emitPixivSync(false)
            if (ingested) {
                emitPixivRefresh('sync.ingested', null, 'works')
            }
            if (syncCooldownUntil > Date.now()) {
                scheduleSyncKick(syncCooldownUntil - Date.now() + 200)
            }
        }
    }
    const queueTimer = setInterval(() => {
        void drainPixivQueue()
    }, 5_000)
    queueTimer.unref?.()
    effects.push(() => clearInterval(queueTimer))
    effects.push(() => {
        if (syncKickTimer !== null) {
            clearTimeout(syncKickTimer)
            syncKickTimer = null
        }
    })
    // 启动后主动检查一次队列：不必等第一个轮询周期，登录后的待同步作品能立刻开始。
    scheduleSyncKick(1_500)
    return () => {
        for (const off of effects) {
            off()
        }
        database.close()
    }
}
