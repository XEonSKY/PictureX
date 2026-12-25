import {
    AppError,
    pixivRestoreResultSchema,
    type EngineEvent,
    type Router,
    type TaskSummary,
} from '../../../renderer/contracts'
import { signMediaUrl } from '../../../renderer/contracts/signing'
import type { AppDatabase } from '../../data/database'

import { getOrCreateMachineId } from '../../data/id'
import { isTerminalTaskStatus, type TaskCenter } from '../../data/jobs'
import { getSettingsStore } from '../../data/settings'
import { createFailureThrottle } from '../../data/net/log-throttle'
import { createPixivImageCache } from './image-cache'
import { pixivPaceProfile } from './pace'
import { syncAlbumPixiv } from './sync'
import { refreshMissingPixivTagCovers, syncPixivProfileImages } from './profile-images'
import { syncPixivLibrary } from './library'
import { countMissingLibraryWorks, fillMissingLibraryWorks } from './library-fill'
import { restorePixivMissing } from './restore'
import { readPixivStatus } from './status'
import { PixivClient } from './client'
import { ensurePixivCredentials } from './credentials'
import { configurePixivConnection, describePixivRequestRoute, pixivFetch } from './pixiv-connection'
import { configurePixivLanguage } from './headers'
import { cleanupLegacyPixivData } from './cache-db'
import { clearPixivOnlineCache, configurePixivOnlineCache } from './online-cache'
import { registerPixivRoutes } from './route/pixiv.route.ts'
import type { PixivReadQuery } from './works'
import { cleanupUnlinkedAlbum } from './unbind'
import { pixivSchema, upgradePixivSchema } from './schema'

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
    /** 只读查询 worker 执行器；缺失时重查询退回同步执行 */
    readonly readQuery?: PixivReadQuery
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
    onAlbumDeleted: (handler: (albumId: string) => void) => () => void
    /**
     * 订阅相册解除关联事件。
     *
     * @param handler 相册解除关联回调，载荷为相册 ID
     * @returns 取消订阅函数
     */
    onAlbumUnlinked: (handler: (albumId: string) => void) => () => void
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
        database,
        router,
        taskCenter,
        mediaSecret,
        readQuery,
        logger,
        emit,
        registerTaskLauncher,
        onAlbumDeleted,
        onAlbumUnlinked,
    } = context

    const effects: (() => void)[] = []

    database.handle.exec(pixivSchema)
    upgradePixivSchema(database)

    const settingsStore = getSettingsStore(dataDir)
    configurePixivConnection(settingsStore.get('pixiv.connection'))
    configurePixivLanguage(settingsStore.get('appearance.language'))
    // 旧布局的图片与 JSON 缓存都能联网重建：升级时直接删除，不做迁移。
    cleanupLegacyPixivData(dataDir)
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
        database,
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
     * @returns 无
     */
    function emitPixivRefresh(reason: string, albumId: string | null): void {
        refreshEventSeq += 1
        emit({
            type: 'pixiv.refresh',
            seq: refreshEventSeq,
            scope: 'all',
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
        clearPixivOnlineCache()
        resetPixivClient(dataDir)
    })

    // 同一资产在进程内复用同一签名地址，渲染层才能命中磁盘缓存。
    const coverUrlCache = new Map<string, { url: string; expiresAt: number }>()
    /** 封面用第一条本地资产的 1024 档缩略图签名地址；缺失档位由引擎就近回退。 */
    const pixivCoverUrl = (albumId: string, seq: number): string | null => {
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

    /**
     * 后台同步相册 Pixiv 元数据。
     *
     * @param taskId 任务 ID
     * @param albumId 相册 ID
     * @param seqs 限定资产序号
     * @param limit 单批大小
     * @param downloadMissingPages 是否下载缺失分P
     * @returns 无
     */
    function launchPixivSync(
        taskId: string,
        albumId: string,
        seqs: number[] | undefined,
        limit: number | undefined,
        downloadMissingPages: boolean,
    ): void {
        try {
            taskCenter.start(taskId)
        } catch (error) {
            logger.error(
                'Pixiv sync failed to start',
                error instanceof Error ? error.message : error,
            )
            taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            return
        }
        logger.info(`Pixiv request proxy: ${describePixivRequestRoute()}`)
        const signal = taskCenter.signal(taskId)
        let lastSyncStage: string | undefined
        void (async () => {
            try {
                const result = await syncAlbumPixiv({
                    database,
                    dataDir,
                    albumId,
                    seqs,
                    limit,
                    prefetchDetails: true,
                    prefetchLanes: pixivPaceProfile(
                        settingsStore.get('pixiv.syncPace') as string | undefined,
                    ).lanes,
                    downloadMissingPages,
                    deviceId: getOrCreateMachineId(dataDir),
                    signal,
                    waitIfPaused: () => taskCenter.waitIfPaused(taskId, signal),
                    autoBookmarkAfterDownload: settingsStore.get('pixiv.autoBookmarkAfterDownload'),
                    logger,
                    onProgress: (progress) => {
                        const stage = progress.stage
                        const force = stage !== undefined && stage !== lastSyncStage
                        if (stage !== undefined) {
                            lastSyncStage = stage
                        }
                        taskCenter.reportProgress(
                            taskId,
                            progress.done,
                            progress.total,
                            progress.current,
                            force,
                        )
                    },
                })
                if (signal.aborted) {
                    taskCenter.cancel(taskId)
                    return
                }
                if (result.truncated) {
                    // 熔断是「部分完成」而不是成功：进度停在真实处理数，断点已保存，可继续同步。
                    taskCenter.partial(taskId, result, result.processed ?? 0)
                    return
                }
                taskCenter.complete(taskId, result)
                // 相册同步只补已有作品的元数据与缺页：同步的就是自动下载目标相册时，
                // 顺手把资料库里还没有本地副本的作品补进来，作品数才会真的增长。
                if (albumId === pixivDownloadAlbumId()) {
                    startPixivLibraryFill()
                }
            } catch (error) {
                if (signal.aborted) {
                    taskCenter.cancel(taskId)
                    return
                }
                logger.error('Pixiv sync failed', error instanceof Error ? error.message : error)
                // 认证失效是终态：直接落脚在「重新登录」，不要再走熔断/重试。
                if (error instanceof AppError && error.code === 'UNAUTHORIZED') {
                    taskCenter.fail(taskId, 'PIXIV_AUTH_REQUIRED')
                    return
                }
                taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            } finally {
                const settled = taskCenter.get(taskId)
                if (settled && !isTerminalTaskStatus(settled.status)) {
                    taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
                }
            }
        })().catch((error: unknown) => {
            logger.error(
                'Pixiv sync background task failed unexpectedly',
                error instanceof Error ? error.message : error,
            )
        })
    }

    /**
     * 后台补全本地缺失的 Pixiv 资产。
     *
     * @param taskId 任务 ID
     * @param albumId 相册 ID
     * @param body 补全请求
     * @returns 无
     */
    function launchPixivRestore(
        taskId: string,
        albumId: string,
        body: {
            seqs?: readonly number[]
            target: 'thumb' | 'original'
            minIntervalMs?: number
        },
    ): void {
        try {
            taskCenter.start(taskId)
        } catch (error) {
            logger.error(
                'Pixiv restore failed to start',
                error instanceof Error ? error.message : error,
            )
            taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            return
        }
        const signal = taskCenter.signal(taskId)
        taskCenter.progress(taskId, 0)
        void (async () => {
            let failed = 0
            try {
                const result = await restorePixivMissing({
                    database,
                    dataDir,
                    albumId,
                    target: body.target,
                    ...(body.seqs === undefined ? {} : { seqs: body.seqs }),
                    signal,
                    onProgress: (done, total, current) => {
                        taskCenter.progress(taskId, done, total)
                        taskCenter.setCurrent(taskId, current)
                    },
                    onError: (illustId, error) => {
                        failed += 1
                        logger.warn('Pixiv restore single page failed', {
                            illustId,
                            detail: error instanceof Error ? error.message : error,
                        })
                    },
                })
                const filled = pixivRestoreResultSchema.parse({
                    works: result.works,
                    linked: result.linked,
                    downloaded: result.downloaded,
                    failed: Math.max(result.failed, failed),
                    skipped: 0,
                    fileMissing: result.fileMissing,
                    thumbs: result.linked,
                    originals: body.target === 'original' ? result.downloaded : 0,
                })
                if (signal.aborted) {
                    taskCenter.cancel(taskId)
                    return
                }
                taskCenter.complete(taskId, filled)
            } catch (error) {
                if (signal.aborted) {
                    taskCenter.cancel(taskId)
                    return
                }
                logger.error('Pixiv restore failed', error instanceof Error ? error.message : error)
                taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            } finally {
                const settled = taskCenter.get(taskId)
                if (settled && !isTerminalTaskStatus(settled.status)) {
                    taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
                }
            }
        })().catch((error: unknown) => {
            logger.error(
                'Pixiv restore background task failed unexpectedly',
                error instanceof Error ? error.message : error,
            )
        })
    }

    /**
     * 按需轻量更新 Pixiv 资料库。
     *
     * 不创建任务、不写任务进度、不进任务中心：只在用户手动触发时做一轮增量翻页，
     * 同一时间的重复触发复用同一次在途请求；失败只记录日志并回传调用方，
     * 已缓存的本地数据保持不变。
     *
     * @returns 本次同步结果
     */
    let librarySyncInFlight: ReturnType<typeof syncPixivLibrary> | null = null
    function requestPixivLibrarySync(signal?: AbortSignal): ReturnType<typeof syncPixivLibrary> {
        if (librarySyncInFlight !== null) {
            return librarySyncInFlight
        }
        const run = (async () => {
            try {
                const result = await syncPixivLibrary({
                    database,
                    dataDir,
                    logger,
                    ...(signal === undefined ? {} : { signal }),
                })
                clearPixivOnlineCache()
                logger.info('Pixiv library lightweight sync completed', {
                    synced: result.synced,
                    skipped: result.skipped,
                    complete: result.complete,
                })
                // 资料库可能刚写入新的头像/推荐图地址，后台补一轮本地缓存。
                syncProfileImages()
                // 元数据入库不等于本地有图：开了自动下载就把资料库里还缺副本的作品补进相册。
                startPixivLibraryFill()
                return result
            } catch (error) {
                logger.warn('Pixiv library lightweight sync failed', {
                    message: error instanceof Error ? error.message : String(error),
                })
                throw error
            }
        })()
        librarySyncInFlight = run
        void run
            .finally(() => {
                if (librarySyncInFlight === run) {
                    librarySyncInFlight = null
                }
            })
            .catch(() => undefined)
        return run
    }

    /** 自动下载的目标相册；未选择时为空串。 */
    function pixivDownloadAlbumId(): string {
        const albumId = settingsStore.get('pixiv.downloadAlbumId')
        return typeof albumId === 'string' ? albumId.trim() : ''
    }

    /**
     * 判断是否需要补一轮本地作品。
     *
     * 只有打开「同步时自动下载新收藏」并选好目标相册才补图；除此之外
     * 同步只写元数据，绝不因为一次同步悄悄往相册里堆几百件原图。
     *
     * @returns 需要补图时返回 true
     */
    function shouldFillLibrary(): boolean {
        return (
            settingsStore.get('pixiv.autoDownloadBookmarked') === true &&
            pixivDownloadAlbumId().length > 0
        )
    }

    /**
     * 在资料库同步之后补一轮本地作品。
     *
     * 独立成一个任务：补图要逐件下原图，耗时远大于翻页同步，塞进同步任务
     * 会让前端等待超时，也没法单独取消。
     *
     * @returns 无
     */
    function startPixivLibraryFill(): void {
        if (!shouldFillLibrary()) {
            return
        }
        const albumId = pixivDownloadAlbumId()
        if (countMissingLibraryWorks(database, albumId) === 0) {
            return
        }
        // 已有在跑的补图任务就复用，避免连续同步堆出多个下载队列。
        const running = taskCenter
            .list()
            .items.find((item) => item.type === 'pixiv-fill' && !isTerminalTaskStatus(item.status))
        if (running) {
            return
        }
        const task = taskCenter.create({ type: 'pixiv-fill', albumId })
        launchPixivLibraryFill(task.id)
    }

    /**
     * 后台把资料库里还没有本地副本的作品下载进相册。
     *
     * @param taskId 任务 ID
     * @returns 无
     */
    function launchPixivLibraryFill(taskId: string): void {
        const albumId = pixivDownloadAlbumId()
        if (albumId.length === 0) {
            taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            return
        }
        try {
            taskCenter.start(taskId)
        } catch (error) {
            logger.error(
                'Pixiv local fill failed to start',
                error instanceof Error ? error.message : error,
            )
            taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            return
        }
        logger.info(`Pixiv request proxy: ${describePixivRequestRoute()}`)
        const signal = taskCenter.signal(taskId)
        void (async () => {
            try {
                const result = await fillMissingLibraryWorks({
                    database,
                    dataDir,
                    albumId,
                    client: await pixivClientFor(dataDir, 'background'),
                    ugoiraToGif: settingsStore.get('pixiv.ugoiraToGif') !== false,
                    bookmarkAfter: false,
                    deviceId: getOrCreateMachineId(dataDir),
                    signal,
                    waitIfPaused: () => taskCenter.waitIfPaused(taskId, signal),
                    logger,
                    onProgress: (done, total, current) => {
                        taskCenter.reportProgress(taskId, done, total, current)
                    },
                })
                if (signal.aborted) {
                    taskCenter.cancel(taskId)
                    return
                }
                taskCenter.complete(taskId, result)
                emitPixivRefresh('library-fill', albumId)
                logger.info('Pixiv local fill completed', { ...result })
            } catch (error) {
                if (signal.aborted) {
                    taskCenter.cancel(taskId)
                    return
                }
                logger.error(
                    'Pixiv local fill failed',
                    error instanceof Error ? error.message : error,
                )
                taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
            } finally {
                const settled = taskCenter.get(taskId)
                if (settled && !isTerminalTaskStatus(settled.status)) {
                    taskCenter.fail(taskId, 'PIXIV_SYNC_FAILED')
                }
            }
        })().catch((error: unknown) => {
            logger.error(
                'Pixiv library fill background task failed unexpectedly',
                error instanceof Error ? error.message : error,
            )
        })
    }

    /**
     * 按任务载荷重启中断的 Pixiv 任务。
     *
     * @param task 中断任务
     * @returns 无
     */
    const relaunchTask = (task: TaskSummary): void => {
        if (task.type === 'pixiv-sync') {
            const payload = task.payload as {
                seqs?: unknown
                limit?: unknown
                downloadMissingPages?: unknown
            } | null
            const seqs = Array.isArray(payload?.seqs)
                ? (payload.seqs as unknown[]).filter(
                      (value): value is number => typeof value === 'number',
                  )
                : undefined
            const limit =
                typeof payload?.limit === 'number' && payload.limit > 0 ? payload.limit : undefined
            if (!task.albumId) {
                throw new AppError('CONFLICT', 'Pixiv 同步任务缺少相册')
            }
            launchPixivSync(
                task.id,
                task.albumId,
                seqs,
                limit,
                payload?.downloadMissingPages === true,
            )
            return
        }
        if (task.type === 'pixiv-restore') {
            const payload = task.payload as {
                seqs?: unknown
                target?: unknown
                minIntervalMs?: unknown
            } | null
            const seqs = Array.isArray(payload?.seqs)
                ? (payload.seqs as unknown[]).filter(
                      (value): value is number => typeof value === 'number',
                  )
                : undefined
            if (!task.albumId) {
                throw new AppError('CONFLICT', 'Pixiv 缺失补全任务缺少相册')
            }
            launchPixivRestore(task.id, task.albumId, {
                ...(seqs === undefined ? {} : { seqs }),
                target: payload?.target === 'original' ? 'original' : 'thumb',
                ...(typeof payload?.minIntervalMs === 'number'
                    ? { minIntervalMs: payload.minIntervalMs }
                    : {}),
            })
            return
        }
        if (task.type === 'pixiv-fill') {
            launchPixivLibraryFill(task.id)
        }
    }
    const unregisterLauncher = registerTaskLauncher('pixiv-sync', relaunchTask)
    effects.push(() => unregisterLauncher)
    const unregisterRestore = registerTaskLauncher('pixiv-restore', relaunchTask)
    effects.push(() => unregisterRestore)
    const unregisterFill = registerTaskLauncher('pixiv-fill', relaunchTask)
    effects.push(() => unregisterFill)

    // 相册被删除或解除关联时清理模块自有表与不再被引用的本地缓存；
    // 引擎不认识这些表，模块必须自己兜住孤儿行。
    const unsubscribeDeleted = onAlbumDeleted((albumId) => {
        void cleanupUnlinkedAlbum({
            database,
            cache: pixivImageCache,
            albumId,
        })
            .then((result) => {
                database.prepare('DELETE FROM pixiv_marks WHERE album_id = ?').run(albumId)
                database.prepare('DELETE FROM pixiv_ignored_assets WHERE album_id = ?').run(albumId)
                database.prepare('DELETE FROM pixiv_fill_retries WHERE album_id = ?').run(albumId)
                logger.debug('Pixiv album delete cleanup completed', { albumId, ...result })
                emitPixivRefresh('album.deleted', albumId)
            })
            .catch((error: unknown) => {
                logger.debug('Pixiv album delete cleanup failed', { albumId, error })
            })
    })
    effects.push(() => unsubscribeDeleted)
    const unsubscribeUnlinked = onAlbumUnlinked((albumId) => {
        void cleanupUnlinkedAlbum({
            database,
            cache: pixivImageCache,
            albumId,
        })
            .then((result) => {
                // 解绑同样要清掉相册级 Pixiv 标记与补齐重试记录，避免残留孤儿行。
                database.prepare('DELETE FROM pixiv_marks WHERE album_id = ?').run(albumId)
                database.prepare('DELETE FROM pixiv_ignored_assets WHERE album_id = ?').run(albumId)
                database.prepare('DELETE FROM pixiv_fill_retries WHERE album_id = ?').run(albumId)
                logger.debug('Pixiv album unlink cleanup completed', { albumId, ...result })
                emitPixivRefresh('album.unlinked', albumId)
            })
            .catch((error: unknown) => {
                logger.debug('Pixiv album unlink cleanup failed', { albumId, error })
            })
    })
    effects.push(() => unsubscribeUnlinked)

    registerPixivRoutes(router, {
        options: { dataDir },
        logger,
        database,
        taskCenter,
        pixivCoverUrl,
        launchPixivSync,
        syncPixivLibrary: requestPixivLibrarySync,
        assertPixivImageUrl,
        pixivImageCache,
        mediaSecret,
        ...(readQuery === undefined ? {} : { readQuery }),
        imageFailureThrottle: createFailureThrottle(60_000),
        launchPixivRestore,
        requirePixivClient: () => pixivClientFor(dataDir),
        resetPixivClient: () => resetPixivClient(dataDir),
        toUserPage,
        userOffset,
    })
    logger.info('Pixiv routes registered')
    return () => {
        for (const off of effects) {
            off()
        }
    }
}
