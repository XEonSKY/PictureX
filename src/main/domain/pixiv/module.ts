import {
    AppError,
    type EngineEvent,
    type Router,
    type TaskSummary,
} from '../../../renderer/contracts'
import { signMediaUrl } from '../../../renderer/contracts/signing'
import type { AppDatabase } from '../../data/database'

import type { TaskCenter } from '../../data/jobs'
import { getSettingsStore } from '../../data/settings'
import { createFailureThrottle } from '../../data/net/log-throttle'
import { createPixivImageCache } from './image-cache'
import { pixivPaceProfile } from './pace'
import { refreshMissingPixivTagCovers, syncPixivProfileImages } from './profile-images'
import { bumpPixivDataRevision } from './query-version'
import { bindLocalMatchCore } from './local-match'
import { upsertPixivWork } from './store'
import { readPixivStatus } from './status'
import { PixivClient } from './client'
import { ensurePixivCredentials } from './credentials'
import { configurePixivConnection, describePixivRequestRoute, pixivFetch } from './pixiv-connection'
import { configurePixivLanguage } from './headers'
import { configurePixivOnlineCache } from './online-cache'
import { registerPixivRoutes } from './route/pixiv.route.ts'
import { dirname, join } from 'node:path'
import { openSqliteDatabase } from '../../data/database/sqlite'
import { pixivDatabaseSchemaSql } from '../../data/database/pixiv-schema'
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
}

/**
 * 注册 Pixiv 引擎模块。
 *
 * 生命周期与引擎进程一致：登记 Pixiv 数据表、路由与任务重启器，订阅相册删除 / 解绑清理。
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
        logger,
        emit,
        onAlbumDeleted,
        onAlbumUnlinked,
    } = context

    const effects: (() => void)[] = []

    const pixivConnection = openSqliteDatabase(join(dirname(coreDatabase.path), 'pixiv.db'), {
        schema: pixivDatabaseSchemaSql,
        foreignKeys: false,
    })
    pixivConnection.handle.exec(
        `ATTACH DATABASE '${coreDatabase.path.replaceAll("'", "''")}' AS app`,
    )
    pixivConnection.handle.exec(
        `CREATE TEMP VIEW albums AS
         SELECT album_id, path, type, name, created_at, updated_at,
                album_id AS id, path AS root_path, type AS kind
         FROM app.albums`,
    )
    pixivConnection.handle.exec(`
        CREATE TEMP VIEW pixiv_illusts AS
        SELECT i.illust_id AS id, i.title, i.user_name, i.page_count, i.thumb_url,
            i.updated_at, i.user_id,
            CASE WHEN i.illust_type = 'ugoira' THEN 1 ELSE 0 END AS is_ugoira,
            i.fetched_at, i.status, i.illust_type,
            CASE WHEN i.create_date IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%SZ', i.create_date, 'unixepoch') END AS create_date,
            i.width, i.height, i.x_restrict, i.sanity_level, i.stats_json, i.description,
            i.series_id, i.series_title, i.series_order, i.origin, i.has_local_ever,
            i.local_first_seen_at, i.local_last_seen_at
        FROM main.pixiv_illusts i;
        CREATE TEMP VIEW pixiv_tags AS
        SELECT tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source
        FROM main.pixiv_tags;
        CREATE TEMP VIEW pixiv_authors AS
        SELECT user_id, user_name, account, comment, avatar_url, following, total_works, fetched_at,
               cover_url, cover_local_key, cover_fetched_at, status
        FROM main.pixiv_authors;
    `)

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
    })

    /** 引擎事件序号；pixiv.refresh 与 pixiv.image 共用单调递增序。 */
    let refreshEventSeq = 0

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

    // 登录状态下启动即补一轮：之前同步过作品但图片还没落盘的记录会在这里补齐。
    if (readPixivStatus(dataDir).configured) {
        // 启动先让首屏与在线列表跑起来，再在后台慢慢补图。
        setTimeout(syncProfileImages, 5_000).unref()
    }
    effects.push(() => () => {
        resetPixivClient(dataDir)
    })

    // 同一资产在进程内复用同一签名地址，渲染层才能命中磁盘缓存。
    const coverUrlCache = new Map<string, { url: string; expiresAt: number }>()
    /** 封面用第一条本地资产的 1024 档缩略图签名地址；缺失档位由引擎就近回退。 */
    const pixivCoverUrl = (albumId: number, seq: number): string | null => {
        const key = `${albumId}:${String(seq)}`
        const now = Date.now()
        const cached = coverUrlCache.get(key)
        if (cached && cached.expiresAt > now) {
            return cached.url
        }
        const url = signMediaUrl(
            mediaSecret,
            { kind: 'thumb', albumId, seq, size: 1024 },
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
        assertPixivImageUrl,
        pixivImageCache,
        mediaSecret,
        imageFailureThrottle: createFailureThrottle(60_000),
        requirePixivClient: () => pixivClientFor(dataDir),
        resetPixivClient: () => resetPixivClient(dataDir),
        toUserPage,
        userOffset,
    })
    logger.info('Pixiv routes registered')
    // 相册自动扫描登记到 pixiv_sync_queue 的缺失作品：后台按限速拉取详情并写入 pixiv.db。
    let pixivQueueRunning = false
    const drainPixivQueue = async (): Promise<void> => {
        if (pixivQueueRunning) {
            return
        }
        const status = readPixivStatus(dataDir)
        if (!status.configured || !status.loggedIn) {
            return
        }
        const nowSec = Math.floor(Date.now() / 1000)
        const pending = database
            .prepare(
                `SELECT illust_id, attempts FROM pixiv_sync_queue
                 WHERE next_retry_at <= ? ORDER BY requested_at ASC LIMIT 5`,
            )
            .all(nowSec) as { illust_id: string; attempts: number }[]
        if (pending.length === 0) {
            return
        }
        pixivQueueRunning = true
        try {
            const client = await pixivClientFor(dataDir, 'background')
            for (const row of pending) {
                try {
                    const detail = await client.illustDetail(row.illust_id)
                    upsertPixivWork(database, detail, Date.now())
                    database
                        .prepare('DELETE FROM pixiv_sync_queue WHERE illust_id = ?')
                        .run(row.illust_id)
                } catch (error) {
                    const attempts = Number(row.attempts) + 1
                    const delaySec = Math.min(3600, 60 * 2 ** Math.min(attempts, 6))
                    database
                        .prepare(
                            `UPDATE pixiv_sync_queue
                             SET attempts = ?, next_retry_at = ?, last_error = ?
                             WHERE illust_id = ?`,
                        )
                        .run(
                            attempts,
                            nowSec + delaySec,
                            error instanceof Error ? error.message.slice(0, 300) : String(error),
                            row.illust_id,
                        )
                }
            }
        } catch (error) {
            logger.warn('Pixiv sync queue failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        } finally {
            pixivQueueRunning = false
        }
    }
    const queueTimer = setInterval(() => {
        void drainPixivQueue()
    }, 15_000)
    queueTimer.unref?.()
    effects.push(() => clearInterval(queueTimer))
    return () => {
        for (const off of effects) {
            off()
        }
        database.close()
    }
}
