import { mkdirSync, existsSync, rmSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import { nowSeconds } from './data/util/time'
import {
    AppError,
    createRouter,
    encodeSystemMessageText,
    type EngineEvent,
    type KernelRequest,
    type KernelResponse,
    textValue,
} from '../renderer/contracts'
import { LruMap, setCoreLogger } from './data/util'
import { queryInChunks } from './data/util/in-chunks'
import { cleanupLegacyDataLayout, DATA_LAYOUT_DIRS } from './data/util/data-layout'
import { registerPixivModule } from './domain/pixiv'
import { type ThumbTier } from './asset-rows'
import { linkFolder } from './data/album/linked'
import { ensureLooseAlbum, populateLooseThumb } from './data/album/loose'
import { openAppDatabase, deleteAlbumData } from './data/database'
import {
    flushAlbumSyncOutbox,
    openAlbumDatabase,
    replayAlbumSyncOutbox,
} from './data/album/album-db'
import { flushProfileIndex } from './domain/pixiv/profile-pack'
import { createFileLogger } from './system/log'
import { createSystemMessage } from './system/messages'
import {
    closeAlbumDatabase,
    closeAllAlbumDatabases,
    createAlbumData,
    importAlbumDatabase,
    openAlbumData,
    refreshAlbumState,
    saveAlbumStatus,
    syncAlbumMeta,
} from './data/album'
import { generateAlbumId, getOrCreateMachineId } from './data/id'
import { cleanupStaleLocks, cleanupStaleWriteLocks, withAlbumWriteLock } from './data/locks'
import { hashFile } from './data/import'
import { createComputePool, createTaskCenter, isTerminalTaskStatus } from './data/jobs'
import { type ComputePoolLike, type ComputeTask } from './data/jobs'
import { type TaskSummary } from '../renderer/contracts'
import { analyzeAssetFile, resolveFfmpegPath } from './data/media'
import { configureHashTaskRunner } from './data/import/hash'
import { renderThumbnail } from './data/media/image'
import { configureThumbRenderPool } from './data/media/thumbs/warm'
import { repairLinkedLegacyStorageKeys, restoreAllOwnedMediaLayouts } from './data/media/layout'
import { reclaimVideoCaches } from './data/media/video/reclaim'
import { auditOrphanFiles } from './data/media/orphan-audit'
import {
    VideoTranscodeQueue,
    detectAvailableEncoders,
    selectVideoEncoder,
    softwareEncoder,
    type VideoEncoderChoice,
    type VideoProbe,
} from './data/media/video'
import {
    applyAssetTagIds,
    mergeAssetTagIds,
    removeAssetTagIds,
    resolveTagIds,
    normalizeTagStore,
} from './data/tags'
import { getSettingsStore } from './data/settings'
import { configureNetwork } from './data/net/proxy'
import { describeFetchError } from './data/net/errors'
import { registerSystemRoutes } from './domain/system.route.ts'
import { registerAlbumRoutes } from './domain/albums.route.ts'
import { registerAssetRoutes } from './domain/assets.route.ts'
import { registerGroupRoutes } from './domain/groups.route.ts'
import { registerExportRoutes } from './domain/exports.route.ts'
import { registerImportRoutes } from './domain/imports.route.ts'
import { registerTaskRoutes } from './domain/tasks.route.ts'
import { registerMediaRoutes } from './domain/media.route.ts'
import { registerTagRoutes } from './domain/tags.route.ts'
import { registerSettingsRoutes } from './domain/settings.route.ts'
import { createTaskOrchestrator } from './task-orchestrator'
import { albumCountColumns, createEngineReader, type AlbumSummaryView } from './kernel-read'
import { resolveAssetFile, toGroupSummary } from './media-resolve'
import {
    albumRootPathOf,
    assertValidAssetFilename,
    decodeAlbumCursor,
    decodeCursor,
    decodeLibraryCursor,
    escapeLike,
    LIBRARY_CURSOR_VERSION,
    parseTagIds,
    readDuplicateMode,
    seedSampleData,
} from './kernel-helpers'

/** 慢请求告警阈值（毫秒）：超过该耗时的请求记一条告警日志；设 5s 避免把代理超时当慢请求。 */
const slowRequestThresholdMs = 5000

/** 引擎日志接口。 */
export interface EngineLogger {
    /**
     * 调试日志，默认不输出；路由请求日志走这一级，`PX_LOG_LEVEL=debug` 时可落盘排查。
     *
     * 注入口必须实现该方法；内部实现会按级别丢弃，不会产生写入开销。
     */
    debug: (message: string, meta?: unknown) => void
    /** 普通日志 */
    info: (message: string, meta?: unknown) => void
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
    /** 错误日志 */
    error: (message: string, meta?: unknown) => void
}

/** 引擎创建参数。 */
export interface EngineOptions {
    /** 数据目录，`app.db` 创建于此 */
    dataDir: string
    /** 是否写入示例数据，默认 false */
    seedSample?: boolean
    /** 日志实现，默认输出到控制台 */
    logger?: EngineLogger
    /** 事件回调，用于向渲染层推送增量 */
    events?: (event: EngineEvent) => void
    /** 主进程注入的计算池（原生/重计算隔离）；省略时使用本地 worker 池。 */
    computePools?: {
        readonly hash?: ComputePoolLike
        readonly analyze?: ComputePoolLike
        readonly encode?: ComputePoolLike
        readonly query?: ComputePoolLike
    }
    /** 媒体 URL 签名密钥（由主进程直接注入，避免依赖进程环境变量） */
    mediaSecret?: string
    /** 应用版本号（由主进程直接注入） */
    appVersion?: string
    /** 是否校验响应契约（开发/测试或 PX_CONTRACT_CHECK=1 时打开，打包版关闭） */
    contractCheck?: boolean
}

/** 引擎实例。 */
export interface Engine {
    /** 数据目录 */
    readonly dataDir: string
    /** `app.db` 绝对路径 */
    readonly dbPath: string
    /**
     * 处理一个 IPC 请求信封。
     *
     * @param envelope 请求信封
     * @param options 取消信号
     * @returns 响应信封
     */
    handle: (
        envelope: KernelRequest,
        options?: { signal?: AbortSignal },
    ) => Promise<KernelResponse<unknown>>
    /** 关闭数据库连接（同步收尾：取消任务后直接关库；不等待在途流水线收敛）。 */
    close: () => void
    /**
     * 生产退出路径：先取消并等在途流水线收敛（最多 5s），再关库。
     *
     * 与 {@link Engine.close} 的区别在于会等待写库收敛，避免孤儿文件与状态残留（ENG-01）。
     *
     * @returns 数据库关闭后兑现
     */
    shutdown: () => Promise<void>
    /**
     * 把 WAL 落盘（`wal_checkpoint(TRUNCATE)`），供系统休眠前调用。
     *
     * 不关闭连接；崩溃/休眠后 WAL 本可自动恢复，这里主动收敛是为了在长时间挂起前把
     * 已提交事务固化到主库文件，降低异常断电时 `-wal` 体积与恢复成本。
     *
     * @returns 无
     */
    checkpoint: () => void
}

/** 示例数据使用的本机 ID。 */

/**
 * 创建引擎实例。
 *
 * 打开 `app.db`、应用迁移、写入示例数据并注册首批路由。
 *
 * @param options 引擎参数
 * @returns 引擎实例
 */
export async function createEngine(options: EngineOptions): Promise<Engine> {
    // 先读设置再建日志：文件级别与保留天数由设置决定，环境变量仍可覆盖级别。
    const settingsStore = getSettingsStore(options.dataDir)
    const initialSettings = settingsStore.snapshot()
    const logger =
        options.logger ??
        createFileLogger(options.dataDir, {
            fileLevel: settingsStore.get('system.logLevel'),
            retentionDays: settingsStore.get('system.logRetentionDays'),
        })
    // 引擎内其它模块（如显卡探测）不再直接写控制台，统一走日志。
    configureNetwork(initialSettings)
    // 宿主不承载业务：只提供上下文、配置、日志与模块注册表，具体能力由模块装载。
    // 统一日志出口：core / runtime 的默认 console 适配器由宿主接管，落盘与脱敏都走同一实现。
    setCoreLogger(logger)
    /** 引擎是否正在关闭：关闭后导入流水线不再收尾，避免在已关闭的数据库上继续写库。 */
    let closing = false
    /** 引擎关闭第一步是否已执行（幂等，避免 close/shutdown 重复释放扫描与 Pixiv）。 */
    let engineShutdownStarted = false
    /** 数据库是否已关闭（幂等，避免 close 与 shutdown 先后各关一次报错）。 */
    let engineDatabasesClosed = false
    const startedAt = Date.now()
    mkdirSync(options.dataDir, { recursive: true })
    // 先清掉旧插件/旧 Pixiv 布局残留（plugin-data 等套娃目录），再打开数据库。
    cleanupLegacyDataLayout(options.dataDir)
    const dbPath = join(options.dataDir, 'app.db')
    const database = openAppDatabase(dbPath)
    // 历史版本按相册存放标签，这里统一到全局表并重建各相册缓存。
    normalizeTagStore(database)
    if (options.seedSample) {
        seedSampleData(database)
    } else {
        // 旧版本遗留的 root_path 为空记录：逐册走完整删除路径（清理计数/关联表/索引），裸 DELETE 会留 stale 计数（ENG-25）。
        const legacyAlbums = database
            .prepare("SELECT id FROM albums WHERE root_path = ''")
            .all() as { id: string }[]
        database.transaction(() => {
            for (const album of legacyAlbums) {
                deleteAlbumData(database, album.id)
            }
        })
    }
    // 逻辑相册始终存在：即使还没有散装文件，相册列表里也能看到入口。
    ensureLooseAlbum(database, options.dataDir)
    const registeredAlbums = database
        .prepare("SELECT id, root_path, data_dir FROM albums WHERE root_path <> ''")
        .all() as { id: string; root_path: string; data_dir: string }[]
    // 启动时把所有已登记相册的旧 index.db 结构就地升级（含备份），避免仅在后续写操作时才触发。
    for (const album of registeredAlbums) {
        if (album.root_path === '') {
            continue
        }
        const albumDataDir =
            album.data_dir.length > 0 ? album.data_dir : join(album.root_path, '.px')
        if (!existsSync(join(albumDataDir, 'index.db'))) {
            continue
        }
        try {
            openAlbumDatabase(albumDataDir)
            closeAlbumDatabase(albumDataDir)
        } catch (error) {
            logger.warn('Album index database migration failed', {
                albumId: album.id,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    // 进程崩溃后残留的写入锁会让后续写入永久超时，启动时先清理可判定的陈旧锁。
    // 锁写在相册数据目录内，因此按数据目录清理，不再触碰媒体根。
    const cleanedWriteLocks = cleanupStaleWriteLocks(
        registeredAlbums.map((album) =>
            album.data_dir.length > 0 ? album.data_dir : join(album.root_path, '.px'),
        ),
    )
    if (cleanedWriteLocks > 0) {
        logger.warn(`Cleaned ${String(cleanedWriteLocks)} stale album write locks`)
    }
    // 媒体扁平布局恢复属于维护任务：移入就绪后的后台队列，避免启动路径被慢盘整库扫描阻塞。
    /** 在首屏之后执行启动维护：旧分片媒体搬回相册根与相册状态补齐。 */
    async function runStartupMaintenance(): Promise<void> {
        if (closing) {
            return
        }
        // 先重放上次崩溃/退出前尚未物化的相册索引变更，再执行媒体布局恢复与状态补齐。
        try {
            replayAlbumSyncOutbox(database)
        } catch (error) {
            logger.warn('Replaying album sync outbox failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        }
        try {
            const layoutRestore = await restoreAllOwnedMediaLayouts(database, logger)
            if (layoutRestore.moved > 0 || layoutRestore.updated > 0 || layoutRestore.missing > 0) {
                logger.info('Flat media layout restore completed', layoutRestore)
            }
        } catch (error) {
            logger.warn('Flat media layout restore failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        }
        try {
            const repaired = await repairLinkedLegacyStorageKeys(database, logger)
            if (repaired.updated > 0) {
                logger.info('Legacy linked album storage key repair completed', repaired)
            }
        } catch (error) {
            logger.warn('Legacy linked album storage key repair failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        }
        await refreshRegisteredAlbums()
    }

    /**
     * 后台补齐已登记相册的索引与状态。
     *
     * 启动时不再同步遍历全部相册：相册数量多或位于慢盘上时，这一步会把
     * engine.ready 拖后数秒。首屏只需要相册列表，状态可以在就绪后逐册补齐。
     * 每册只做恢复索引与状态刷新，旧分片布局恢复由启动维护的整库遍历统一负责。
     *
     * @returns 无
     */
    async function refreshRegisteredAlbums(): Promise<void> {
        const albums = database
            .prepare("SELECT id, root_path, data_dir FROM albums WHERE root_path <> ''")
            .all() as { id: string; root_path: string; data_dir: string }[]
        for (let index = 0; index < albums.length; index += 1) {
            const album = albums[index]!
            if (closing) {
                return
            }
            try {
                // 运行时索引为空时，从相册自己的数据库恢复内容；随后刷新状态。
                importAlbumDatabase(database, album.id)
                syncAlbumMeta(database, album.id)
                flushAlbumSyncOutbox(database)
                refreshAlbumState(
                    database,
                    album.id,
                    album.root_path,
                    {},
                    album.data_dir.length > 0 ? album.data_dir : undefined,
                )
            } catch (error) {
                saveAlbumStatus(database, album.id, 'error')
                logger.warn('Album status refresh failed', { albumId: album.id, error })
            }
            // 大相册库导入/状态探测很重：每 4 册让出事件循环，避免首屏请求被启动刷新堵住。
            await new Promise<void>((resolve) => {
                setImmediate(resolve)
            })
        }
    }
    const mediaSecret =
        options.mediaSecret ?? process.env['PX_MEDIA_SECRET'] ?? randomBytes(32).toString('hex')
    const taskCenter = createTaskCenter({
        database,
        events: (event) => {
            if (event.type === 'task.progress') {
                options.events?.({
                    type: 'task.progress',
                    seq: event.seq,
                    taskId: event.taskId,
                    taskType: event.taskType,
                    completed: event.completed,
                    total: event.total,
                    current: event.current ?? null,
                })
                return
            }
            options.events?.({
                type: 'task.status',
                seq: event.seq,
                taskId: event.taskId,
                taskType: event.taskType,
                status: event.status,
            })
            if (!closing) {
                recordTaskMessage(event.taskId, event.status)
            }
        },
    })
    const recovered = taskCenter.recover()
    if (recovered > 0) {
        logger.warn(`Interrupted ${String(recovered)} unfinished tasks`)
    }
    const cleanedAlbumLocks = cleanupStaleLocks(database)
    if (cleanedAlbumLocks > 0) {
        logger.warn(`Cleaned ${String(cleanedAlbumLocks)} timed-out album locks`)
    }
    // 外部模块登记的任务重启逻辑；引擎不感知具体任务类型。
    const taskLaunchers = new Map<string, (task: TaskSummary) => void>()
    const mediaCacheRoot = join(options.dataDir, DATA_LAYOUT_DIRS.cache)
    // 视频转码串行执行：多路 x264 会把 CPU 吃满，拖慢渲染进程与协议响应。
    const videoTranscodeQueue = new VideoTranscodeQueue({
        ffmpegPath: resolveFfmpegPath(),
        logger,
    })
    // 视频编码器懒加载：启动后检测一次可用编码器，检测结果就绪前先用软件编码，
    // 不阻塞启动，也不让首个视频请求等待 ffmpeg 探测；路由每次转码时惰性读取最新值。
    let videoEncoder: VideoEncoderChoice = softwareEncoder
    void detectAvailableEncoders(resolveFfmpegPath())
        .then((available) => {
            videoEncoder = selectVideoEncoder(available, process.env.PX_VIDEO_ENCODER)
            logger.info(
                videoEncoder.hardware
                    ? `视频转码启用硬件编码 ${videoEncoder.name}`
                    : '未检测到可用的硬件视频编码器，使用软件编码 libx264',
            )
        })
        .catch((error: unknown) => {
            logger.warn('Video encoder detection failed; using software encoding', error)
        })
    // 转码进度轮询会重复请求同一路由，探测结果按「路径 + 大小 + 修改时间」缓存，避免反复起 ffmpeg。
    /** 浏览器原生可直接播放的容器：探测不可用时按原文件直出。 */
    const chromiumPlayableContainers = new Set(['mp4', 'm4v', 'webm'])

    const videoProbeCache = new Map<string, VideoProbe>()
    const computeCores = Math.max(2, availableParallelism() - 1)
    // 并发上限要为渲染进程留出核心：哈希与图像分析同时满载会把 IPC 与图片解码饿死，
    // 表现就是导入期间界面整体卡顿。哈希是纯 CPU 计算，4 路已能跑满磁盘读取。
    const hashPoolOptions = {
        size: Math.min(4, computeCores),
        workerFile: 'hash-worker.js',
        inline: (task: ComputeTask) => hashFile(textValue(task.payload['path'])),
        label: '哈希',
    }
    // 每个分析任务内部还有 sharp/libvips 的 4 条线程，因此这里限制为 2 路：
    // 2 × 4 = 8 线程，留出核心给渲染进程、缩略图协议与 IPC 请求。
    const analyzePoolOptions = {
        size: Math.min(2, computeCores),
        workerFile: 'analyze-worker.js',
        inline: (task: ComputeTask) =>
            analyzeAssetFile({
                path: textValue(task.payload['path']),
                kind: task.payload['kind'] === 'video' ? 'video' : 'image',
                width: Number(task.payload['width'] ?? 0),
                height: Number(task.payload['height'] ?? 0),
            }),
        label: '资产分析',
    }
    const hashPool: ComputePoolLike =
        options.computePools?.hash ?? createComputePool(hashPoolOptions)
    configureHashTaskRunner((path, signal) =>
        hashPool.run<string>({ kind: 'hash', payload: { path } }, signal),
    )
    const analyzePool: ComputePoolLike =
        options.computePools?.analyze ?? createComputePool(analyzePoolOptions)
    // 缩略图按需生成与预热统一进编码 worker：主线程只做调度与 pack 写入，
    // worker 不可用或测试未构建产物时由 ComputePool 自动内联回退。
    const encodePool: ComputePoolLike =
        options.computePools?.encode ??
        createComputePool({
            size: Math.min(6, computeCores),
            workerFile: 'encode-worker.js',
            label: '缩略图编码',
            inline: async (task: ComputeTask) => {
                const data = await renderThumbnail(
                    String(task.payload['filePath']),
                    Number(task.payload['size'] ?? 256) as Parameters<typeof renderThumbnail>[1],
                    Number(task.payload['quality'] ?? 75),
                )
                return { data: new Uint8Array(data) }
            },
        })
    configureThumbRenderPool(encodePool)
    // 列表/搜索等重只读查询放到独立 worker 连接执行，主线程只做参数拼装与结果映射；
    // 取消信号由 ComputePool 统一处理（排队中移除、在途结果丢弃）。
    const queryPool: ComputePoolLike =
        options.computePools?.query ??
        createComputePool({
            size: Math.min(2, computeCores),
            workerFile: 'query-worker.js',
            label: '只读查询',
            inline: async (task: ComputeTask) => {
                const sql = String(task.payload['sql'])
                const args = (task.payload['args'] ?? []) as (string | number)[]
                return database.prepare(sql).all(...args)
            },
        })
    logger.info('app.db opened', { dbPath })

    // 路由内抛出的非 AppError 异常由 router 统一兜底并降级为 INTERNAL，无需逐路由重复 try/catch。
    const router = createRouter({
        validateResponse:
            options.contractCheck === true || process.env['PX_CONTRACT_CHECK'] === '1',
        onUnknownError: (error, request) => {
            logger.error('Unhandled request error', {
                command: request.command,
                error: error instanceof Error ? (error.stack ?? error.message) : String(error),
                // 只有 "fetch failed" 的日志无法定位 DNS / 代理 / 证书，这里补上真实原因。
                detail: describeFetchError(error),
            })
        },
    })
    // 任务编排抽成独立工厂：导入/分析/预热只依赖显式注入的资源，
    // 引擎主体不再用巨型闭包承载后台流水线。
    // oxlint-disable typescript/unbound-method -- 任务编排工厂返回的是闭包（不依赖 this），解绑安全
    const { refreshAlbumCounts, launchAnalysis, launchImport, launchWarm, drainInFlight } =
        createTaskOrchestrator({
            // oxlint-enable typescript/unbound-method
            database,
            taskCenter,
            logger,
            settingsStore,
            dataDir: options.dataDir,
            mediaCacheRoot,
            analyzePool,
            hashPool,
            isClosing: () => closing,
        })

    /**
     * 相册删除的显式监听者（如 Pixiv 自有表清理）；载荷只传相册 ID。
     *
     * 取代原 旧 core/hooks 全局总线：不再有进程级事件表，模块通过引擎注册的回调联动。
     */
    const albumDeletedListeners = new Set<(albumId: string) => void>()
    /** 相册解除关联的显式监听者；载荷只传相册 ID。 */
    const albumUnlinkedListeners = new Set<(albumId: string) => void>()
    /**
     * 通知全部相册删除监听者；单个监听器异常只记日志，不影响其余。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    function notifyAlbumDeleted(albumId: string): void {
        for (const listener of albumDeletedListeners) {
            try {
                listener(albumId)
            } catch (error) {
                logger.error('album.deleted listener failed', error)
            }
        }
    }
    /**
     * 通知全部相册解除关联监听者；单个监听器异常只记日志。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    function notifyAlbumUnlinked(albumId: string): void {
        for (const listener of albumUnlinkedListeners) {
            try {
                listener(albumId)
            } catch (error) {
                logger.error('album.unlinked listener failed', error)
            }
        }
    }
    const reader = createEngineReader({
        database,
        mediaSecret,
        logger,
        onAlbumUnlinked: notifyAlbumUnlinked,
    })
    /**
     * 创建「关联本地文件夹」相册。
     *
     * 目录里不写任何东西：直接把源目录登记为相册根，扫描其中的媒体文件并只写本地索引。
     *
     * @param body 名称与源目录
     * @returns 相册摘要
     * @throws {AppError} 目录不存在或已被登记时抛出
     */
    async function createLinkedAlbum(body: {
        name: string
        rootPath?: string
    }): Promise<AlbumSummaryView> {
        const raw = body.rootPath?.trim() ?? ''
        if (raw === '') {
            throw new AppError('BAD_REQUEST', '关联相册需要指定文件夹')
        }
        const target = resolve(raw)
        const stat = (() => {
            try {
                return statSync(target)
            } catch {
                return null
            }
        })()
        if (!stat || !stat.isDirectory()) {
            throw new AppError('NOT_FOUND', '文件夹不存在')
        }
        // 同一路径再次关联时复用原相册：文件夹被删除后记录与数据都保留，等待重新关联。
        const registered = database
            .prepare('SELECT id, data_dir FROM albums WHERE root_path = ?')
            .get(target) as { id: string; data_dir: string } | undefined
        if (registered) {
            database
                .prepare(
                    'UPDATE albums SET name = ?, last_opened_at = ?, last_synced_at = ? WHERE id = ?',
                )
                .run(body.name.trim(), nowSeconds(), nowSeconds(), registered.id)
            const lockDir =
                registered.data_dir.length > 0
                    ? registered.data_dir
                    : join(options.dataDir, 'link', registered.id)
            await withAlbumWriteLock(lockDir, () =>
                linkFolder({
                    database,
                    albumId: registered.id,
                    root: target,
                    deviceId: getOrCreateMachineId(options.dataDir),
                }),
            )
            importAlbumDatabase(database, registered.id)
            logger.info('Re-linked existing album', { albumId: registered.id, root: target })
            return reader.readAlbumSummary(registered.id)
        }
        const embedded =
            existsSync(join(target, '.px', 'index.json')) ||
            existsSync(join(target, '.px', 'album.json'))
        // 目录自带 `.px` 时复用清单里的相册 ID：新生成的 ID 与 index.db 里的
        // album_id 不一致会让既有资产一条都导不进来，同一文件夹还会出现第二重身份。
        const embeddedPackage = embedded ? openAlbumData(join(target, '.px'), target) : null
        if (embeddedPackage) {
            const registeredById = database
                .prepare('SELECT id FROM albums WHERE id = ?')
                .get(embeddedPackage.manifest.id) as { id: string } | undefined
            if (registeredById) {
                database
                    .prepare(
                        `UPDATE albums SET name = ?, root_path = ?, data_dir = ?,
                            last_opened_at = ?, last_synced_at = ? WHERE id = ?`,
                    )
                    .run(
                        body.name.trim(),
                        target,
                        embeddedPackage.dataDir,
                        nowSeconds(),
                        nowSeconds(),
                        registeredById.id,
                    )
                await withAlbumWriteLock(embeddedPackage.dataDir, () =>
                    linkFolder({
                        database,
                        albumId: registeredById.id,
                        root: target,
                        deviceId: getOrCreateMachineId(options.dataDir),
                    }),
                )
                importAlbumDatabase(database, registeredById.id)
                logger.info('Re-linked existing album by embedded manifest', {
                    albumId: registeredById.id,
                    root: target,
                })
                return reader.readAlbumSummary(registeredById.id)
            }
        }
        const albumId = embeddedPackage ? embeddedPackage.manifest.id : generateAlbumId()
        const now = nowSeconds()
        const dataDir = embeddedPackage
            ? embeddedPackage.dataDir
            : join(options.dataDir, 'link', albumId)
        if (!embeddedPackage) {
            createAlbumData(dataDir, { name: body.name.trim(), id: albumId }, target)
        }
        database
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at, kind, data_dir)
                 VALUES (?, ?, ?, 0, 0, '{}', 'online', ?, ?, 'linked', ?)`,
            )
            .run(albumId, target, body.name.trim(), now, now, dataDir)
        try {
            // 文件夹自带 `.px` 时先把它记录的资产恢复进来，再扫描补齐新增文件。
            importAlbumDatabase(database, albumId)
            await withAlbumWriteLock(dataDir, () =>
                linkFolder({
                    database,
                    albumId,
                    root: target,
                    deviceId: getOrCreateMachineId(options.dataDir),
                }),
            )
            syncAlbumMeta(database, albumId)
        } catch (error) {
            // 扫描失败时撤销登记，避免留下一个空壳相册。
            database.prepare('DELETE FROM albums WHERE id = ?').run(albumId)
            if (!embedded) {
                closeAlbumDatabase(dataDir)
                rmSync(dataDir, { recursive: true, force: true })
            }
            throw error
        }
        logger.info('Linked album created', { albumId, root: target, dataDir })
        return reader.readAlbumSummary(albumId)
    }

    /** 相册资产计数缓存：翻页时避免对全表 assets 反复做 GROUP BY。 */
    let albumCountCache: {
        readonly at: number
        readonly rows: Map<string, { assets: number; images: number; videos: number }>
    } | null = null
    const albumCountTtlMs = 30_000

    /**
     * 读取相册计数快照。
     *
     * @returns 相册 ID 到计数的映射
     */
    function readAlbumCounts(): Map<string, { assets: number; images: number; videos: number }> {
        const now = Date.now()
        if (albumCountCache && now - albumCountCache.at < albumCountTtlMs) {
            return albumCountCache.rows
        }
        const rows = database
            .prepare(
                `SELECT album_id, ${albumCountColumns}
                 FROM assets INDEXED BY assets_album_kind_idx
                 WHERE deleted_at IS NULL GROUP BY album_id`,
            )
            .all() as {
            album_id: string
            asset_count: number
            image_count: number
            video_count: number
        }[]
        const map = new Map<string, { assets: number; images: number; videos: number }>()
        for (const row of rows) {
            map.set(row.album_id, {
                assets: row.asset_count,
                images: row.image_count,
                videos: row.video_count,
            })
        }
        albumCountCache = { at: now, rows: map }
        return map
    }

    /** 总数缓存：同一过滤条件在短时间内重复翻页时复用 COUNT 结果。 */
    const totalCache = new LruMap<string, { value: number; expiresAt: number }>({ maxEntries: 64 })
    const totalCacheTtlMs = 3_000

    /**
     * 读取或计算总数。
     *
     * @param key 缓存键
     * @param compute 计算函数
     * @returns 总数
     */
    function readCachedTotal(key: string, compute: () => number): number {
        const now = Date.now()
        const cached = totalCache.get(key)
        if (cached && cached.expiresAt > now) {
            return cached.value
        }
        const value = compute()
        totalCache.set(key, { value, expiresAt: now + totalCacheTtlMs })
        return value
    }

    /**
     * 把列表查询窗口函数顺带算出的总数写回短 TTL 缓存，避免再额外 COUNT 全表。
     *
     * @param key 缓存键
     * @param value 总数
     * @returns 无
     */
    function rememberCachedTotal(key: string, value: number): void {
        totalCache.set(key, { value, expiresAt: Date.now() + totalCacheTtlMs })
    }

    /**
     * 给散装相册里还没有缩略图的资产补一轮（历史记录与失败重试都走这里）。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    function backfillLooseThumbs(albumId: string): void {
        const rows = database
            .prepare(
                `SELECT a.seq, a.storage_key FROM assets a
                 WHERE a.album_id = ? AND a.deleted_at IS NULL
                   AND NOT EXISTS (
                       SELECT 1 FROM thumbs.thumb_index t
                       WHERE t.album_id = a.album_id AND t.asset_seq = a.seq
                         AND t.size = 256 AND t.state = 'ready'
                   )
                 ORDER BY a.seq LIMIT 20`,
            )
            .all(albumId) as { seq: number; storage_key: string }[]
        for (const row of rows) {
            populateLooseThumb({
                database,
                dataDir: options.dataDir,
                albumId,
                seq: row.seq,
                filePath: row.storage_key,
            })
        }
    }

    /**
     * 过滤出相册中仍存在且未删除的资产序号。
     *
     * @param albumId 相册 ID
     * @param seqs 候选序号
     * @returns 命中的序号与扩展名，按序号升序
     */
    function readAliveSeqs(albumId: string, seqs: number[]): { seq: number; ext: string }[] {
        const uniqueSeqs = [...new Set(seqs)]
        if (uniqueSeqs.length === 0) {
            return []
        }
        // 固定分块 IN：避免超 SQLite 变量上限，并让语句形态稳定命中缓存。
        return queryInChunks(
            uniqueSeqs,
            (placeholders, batch) =>
                database
                    .prepare(
                        `SELECT seq, ext FROM assets
                     WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})
                     ORDER BY seq ASC`,
                    )
                    .all(albumId, ...batch) as { seq: number; ext: string }[],
        )
            .flat()
            .sort((left, right) => left.seq - right.seq)
    }

    /**
     * 批量给资产打标签。
     *
     * 先按 ID 从全局标签表取名称（查不到的 ID 直接跳过），再对每个有效序号覆盖式写入标签。
     *
     * @param albumId 相册 ID
     * @param seqs 目标资产序号
     * @param tagIds 目标标签 ID
     * @returns 实际处理到的资产数
     */
    function tagAssetsInBatch(
        albumId: string,
        seqs: number[],
        tagIds: string[],
        mode: 'add' | 'remove' | 'replace',
    ): number {
        const uniqueTagIds = [...new Set(tagIds)]
        if (uniqueTagIds.length === 0) {
            return 0
        }
        const tagPlaceholders = uniqueTagIds.map(() => '?').join(', ')
        const tagRows = database
            .prepare(
                `SELECT id, name FROM global_tags WHERE id IN (${tagPlaceholders})
                 ORDER BY name_key ASC`,
            )
            .all(...uniqueTagIds) as { id: string; name: string }[]
        if (tagRows.length === 0) {
            return 0
        }
        // 先整批把标签名解析成 ID：逐个资产调用会让「按名查找/创建」重复上千次。
        const resolvedTagIds = resolveTagIds(
            database,
            albumId,
            tagRows.map((row) => row.name),
        )
        const assetRows = readAliveSeqs(albumId, seqs)
        let affected = 0
        database.transaction(() => {
            for (const row of assetRows) {
                if (mode === 'add') {
                    mergeAssetTagIds(database, albumId, row.seq, resolvedTagIds)
                } else if (mode === 'remove') {
                    removeAssetTagIds(database, albumId, row.seq, resolvedTagIds)
                } else {
                    applyAssetTagIds(database, albumId, row.seq, resolvedTagIds)
                }
                affected += 1
            }
        })
        return affected
    }

    /**
     * 按模板批量重命名资产。
     *
     * 序号升序后第 i 个文件名为「前缀 + 补零后的 start + i + 原扩展名」；只更新仍存在且未删除的行。
     *
     * @param albumId 相册 ID
     * @param seqs 目标资产序号
     * @param template 命名模板：前缀、起始序号与补零位数
     * @returns 实际更新的行数
     */
    function renameAssetsInBatch(
        albumId: string,
        seqs: number[],
        template: { prefix: string; start: number; pad: number },
    ): number {
        // 与单文件重命名共用同一套字符约束：文件名只用于展示与识别，
        // 但任何路径分隔符/控制字符都会污染后续按 filename 的解析与导出。
        assertValidAssetFilename(template.prefix, '文件名前缀')
        const ordered = [...new Set(seqs)].sort((left, right) => left - right)
        const extBySeq = new Map(readAliveSeqs(albumId, ordered).map((row) => [row.seq, row.ext]))
        const targets: { seq: number; filename: string }[] = []
        ordered.forEach((seq, index) => {
            const rawExt = extBySeq.get(seq)
            if (rawExt === undefined) {
                return
            }
            // 扩展名统一带前导点，兼容历史记录里不带点的写法。
            const suffix = rawExt.length === 0 ? '' : rawExt.startsWith('.') ? rawExt : `.${rawExt}`
            const serial = String(template.start + index).padStart(template.pad, '0')
            targets.push({ seq, filename: `${template.prefix}${serial}${suffix}` })
        })
        if (targets.length === 0) {
            return 0
        }
        // 单条 UPDATE + CASE 批量落库，避免逐行往返；按固定块拆分，避免变量数超 SQLite 上限。
        return database.transaction(() => {
            let updated = 0
            for (let start = 0; start < targets.length; start += 200) {
                const batch = targets.slice(start, start + 200)
                const cases = batch.map(() => 'WHEN ? THEN ?').join(' ')
                const where = batch.map(() => '?').join(', ')
                const args: (string | number)[] = []
                for (const target of batch) {
                    args.push(target.seq, target.filename)
                }
                args.push(albumId, ...batch.map((target) => target.seq))
                const result = database
                    .prepare(
                        `UPDATE assets SET filename = CASE seq ${cases} ELSE filename END
                         WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${where})`,
                    )
                    .run(...args)
                updated += Number(result.changes)
            }
            return updated
        })
    }

    /** 任务类型的中文名，用于系统消息标题。 */
    /** 任务类型对应的文案键；未知类型按原样展示类型名。 */
    const taskTypeMessageKeys: Record<string, string> = {
        import: 'message.task.type.import',
        analyze: 'message.task.type.analyze',
        'pixiv-sync': 'message.task.type.pixivSync',
        'pixiv-restore': 'message.task.type.pixivRestore',
        'pixiv-fill': 'message.task.type.pixivFill',
    }

    /** 任务终态对应的文案键；未知状态按原样展示。 */
    const taskStatusMessageKeys: Record<string, string> = {
        completed: 'message.task.status.completed',
        partial: 'message.task.status.partial',
        failed: 'message.task.status.failed',
        interrupted: 'message.task.status.interrupted',
        canceled: 'message.task.status.canceled',
    }

    /**
     * 把任务终态写成一条系统消息。
     *
     * 缩略图预热数量大且无人值守，不产生消息；其余任务只记一条结果，
     * 点击消息回到任务中心即可看到详情。
     *
     * @param taskId 任务 ID
     * @param status 终态
     * @returns 无
     */
    function recordTaskMessage(taskId: string, status: string): void {
        if (!isTerminalTaskStatus(status as TaskSummary['status'])) {
            return
        }
        const task = taskCenter.get(taskId)
        if (!task || task.type === 'warm') {
            return
        }
        const level =
            status === 'completed'
                ? ('success' as const)
                : status === 'failed'
                  ? ('error' as const)
                  : status === 'interrupted'
                    ? ('warning' as const)
                    : ('info' as const)
        // 只写文案键与参数，由渲染层按当前语言翻译；引擎不再产出中文整句。
        const title = encodeSystemMessageText({
            key: 'message.task.title',
            params: {
                task: taskTypeMessageKeys[task.type] ?? task.type,
                status: taskStatusMessageKeys[status] ?? status,
            },
        })
        const body =
            status === 'failed'
                ? (task.errorCode ?? encodeSystemMessageText({ key: 'message.task.body.failed' }))
                : status === 'completed'
                  ? encodeSystemMessageText({
                        key: 'message.task.body.completed',
                        params: { count: task.progress },
                    })
                  : encodeSystemMessageText({ key: 'message.task.body.interrupted' })
        try {
            createSystemMessage(database, {
                kind: 'task',
                level,
                title,
                body,
                link: 'tasks',
            })
        } catch (error) {
            logger.warn(
                'Failed to write system message',
                error instanceof Error ? error.message : error,
            )
        }
    }

    /**
     * 启动后自动续跑上次被标记为中断的任务。
     *
     * 只处理 interrupted：paused 是用户主动暂停，必须等用户自己恢复；
     * completed / failed / cancelled 属于终态。单条恢复失败不影响其它任务。
     *
     * @returns 无
     */
    function resumeInterruptedTasks(): void {
        if (!initialSettings.autoResumeTasks) {
            return
        }
        let cursor: string | undefined
        for (;;) {
            let page: { items: TaskSummary[]; nextCursor: string | null }
            try {
                page = taskCenter.list({
                    status: 'interrupted',
                    limit: 200,
                    ...(cursor === undefined ? {} : { cursor }),
                })
            } catch (error) {
                logger.warn(
                    'Failed to read resumable tasks',
                    error instanceof Error ? error.message : error,
                )
                return
            }
            for (const task of page.items) {
                try {
                    launchExistingTask(task)
                    logger.info('Resumed task automatically', { taskId: task.id, type: task.type })
                } catch (error) {
                    logger.warn('Auto-resume failed', {
                        taskId: task.id,
                        type: task.type,
                        error: error instanceof Error ? error.message : String(error),
                    })
                    try {
                        createSystemMessage(database, {
                            kind: 'task',
                            level: 'warning',
                            title: encodeSystemMessageText({
                                key: 'message.task.title',
                                params: {
                                    task: taskTypeMessageKeys[task.type] ?? task.type,
                                    status: 'message.task.status.resumeFailed',
                                },
                            }),
                            body: error instanceof Error ? error.message : String(error),
                            link: 'tasks',
                        })
                    } catch {
                        // 消息写入失败只影响提示，不打断启动。
                    }
                }
            }
            if (page.nextCursor === null) {
                break
            }
            cursor = page.nextCursor
        }
    }

    /**
     * 按任务类型启动后台执行。
     *
     * @param task 待启动任务
     * @returns 启动后的任务
     * @throws {AppError} 类型不支持或参数缺失时抛出
     */
    function launchExistingTask(task: TaskSummary): TaskSummary {
        // 暂停中的任务执行体还在等待信号，重新 launch 会并行跑第二批；统一先恢复。
        if (task.status === 'paused') {
            return taskCenter.resume(task.id)
        }
        if (task.type === 'import') {
            const payload = task.payload as {
                sourceRoot?: unknown
                sources?: unknown
                options?: {
                    onDuplicate?: unknown
                    autoTagIds?: unknown
                }
            } | null
            const sourceRoot =
                payload && typeof payload.sourceRoot === 'string' ? payload.sourceRoot : ''
            if (!task.albumId || !sourceRoot) {
                throw new AppError('CONFLICT', '导入任务缺少源目录')
            }
            // 断点续跑沿用创建时的源与策略，避免重跑时多源丢失或重复策略回退。
            const sources = Array.isArray(payload?.sources)
                ? payload.sources.filter((item): item is string => typeof item === 'string')
                : []
            const resumeOptions = {
                onDuplicate: readDuplicateMode(payload?.options?.onDuplicate),
                autoTagIds: Array.isArray(payload?.options?.autoTagIds)
                    ? payload.options.autoTagIds.filter(
                          (item): item is string => typeof item === 'string',
                      )
                    : [],
            } as const
            try {
                taskCenter.start(task.id)
            } catch (error) {
                throw new AppError(
                    'CONFLICT',
                    error instanceof Error ? error.message : '任务无法开始',
                )
            }
            launchImport(task.id, task.albumId, sourceRoot, sources, resumeOptions)
            return taskCenter.get(task.id) ?? task
        }
        if (task.type === 'analyze') {
            try {
                taskCenter.start(task.id)
            } catch (error) {
                throw new AppError(
                    'CONFLICT',
                    error instanceof Error ? error.message : '任务无法开始',
                )
            }
            launchAnalysis(taskCenter.get(task.id) ?? task)
            return taskCenter.get(task.id) ?? task
        }
        if (task.type === 'warm') {
            const payload = task.payload as { size?: unknown; seqs?: unknown } | null
            const rawSize = payload?.size
            const size: ThumbTier =
                rawSize === 64 ||
                rawSize === 256 ||
                rawSize === 1024 ||
                rawSize === 2048 ||
                rawSize === 4096
                    ? rawSize
                    : 64
            const seqs = Array.isArray(payload?.seqs)
                ? (payload.seqs as unknown[]).filter(
                      (value): value is number => typeof value === 'number',
                  )
                : undefined
            if (!task.albumId) {
                throw new AppError('CONFLICT', '预热任务缺少相册')
            }
            launchWarm(task.id, task.albumId, size, seqs)
            return taskCenter.get(task.id) ?? task
        }
        // 外部模块可自行登记任务重启逻辑；引擎不认识具体任务类型。
        const externalLauncher = taskLaunchers.get(task.type)
        if (externalLauncher) {
            externalLauncher(task)
            return taskCenter.get(task.id) ?? task
        }
        throw new AppError('CONFLICT', '该任务不支持重新开始')
    }

    /**
     * 图库变更事件序号：只用于事件流排序，与任务事件各自独立计数。
     */
    let libraryEventSeq = 0

    /**
     * 把核心写事件转成渲染层关心的图库变更事件。
     *
     * @param kind 变更类型
     * @param albumId 相册 ID
     * @param seqs 涉及的资产序号
     * @returns 无
     */
    /** 待合并的图库变更：同 tick 内的批量删除/恢复/收藏合并成一条事件。 */
    const pendingLibraryChanges = new Map<
        string,
        {
            kind:
                | 'asset.written'
                | 'asset.deleted'
                | 'asset.restored'
                | 'asset.purged'
                | 'asset.field'
                | 'album.deleted'
                | 'album.updated'
            albumId: string
            seqs: Set<number>
        }
    >()
    let libraryFlushTimer: ReturnType<typeof setTimeout> | null = null

    /** 冲刷合并后的图库变更事件，保持首次出现顺序。 */
    function flushLibraryChanges(): void {
        libraryFlushTimer = null
        if (pendingLibraryChanges.size === 0) {
            return
        }
        const batch = [...pendingLibraryChanges.values()]
        pendingLibraryChanges.clear()
        for (const item of batch) {
            libraryEventSeq += 1
            options.events?.({
                type: 'library.changed',
                seq: libraryEventSeq,
                kind: item.kind,
                albumId: item.albumId,
                seqs: [...item.seqs],
            })
        }
    }

    function forwardLibraryChange(
        kind:
            | 'asset.written'
            | 'asset.deleted'
            | 'asset.restored'
            | 'asset.purged'
            | 'asset.field'
            | 'album.deleted'
            | 'album.updated',
        albumId: string,
        seqs: readonly number[],
    ): void {
        const key = `${kind}\u0000${albumId}`
        let pending = pendingLibraryChanges.get(key)
        if (!pending) {
            pending = { kind, albumId, seqs: new Set<number>() }
            pendingLibraryChanges.set(key, pending)
        }
        for (const seq of seqs) {
            pending.seqs.add(seq)
        }
        if (libraryFlushTimer === null) {
            libraryFlushTimer = setTimeout(flushLibraryChanges, 0)
        }
    }

    /**
     * 核心写操作对渲染层与内置模块的显式回调集合。
     *
     * 取代原 旧 core/hooks 全局总线：路由与读取器不再发全局事件，
     * 而是调用引擎注入的这几个回调。相册删除 / 解绑额外通知内置模块（Pixiv）清理自有表。
     */
    const libraryEvents = {
        assetWritten: (albumId: string, seq: number): void => {
            forwardLibraryChange('asset.written', albumId, [seq])
        },
        assetDeleted: (albumId: string, seq: number): void => {
            forwardLibraryChange('asset.deleted', albumId, [seq])
        },
        assetRestored: (albumId: string, seq: number): void => {
            forwardLibraryChange('asset.restored', albumId, [seq])
        },
        assetField: (albumId: string, seq: number): void => {
            forwardLibraryChange('asset.field', albumId, [seq])
        },
        assetPurged: (albumId: string, seqs: readonly number[]): void => {
            forwardLibraryChange('asset.purged', albumId, seqs)
        },
        albumDeleted: (albumId: string): void => {
            forwardLibraryChange('album.deleted', albumId, [])
            notifyAlbumDeleted(albumId)
        },
        albumUpdated: (albumId: string): void => {
            forwardLibraryChange('album.updated', albumId, [])
        },
        albumUnlinked: (albumId: string): void => {
            notifyAlbumUnlinked(albumId)
        },
    }

    options.events?.({ type: 'engine.ready', seq: 1, pid: process.pid })
    // 启动维护定时器：统一登记，引擎关闭时全部撤销，避免在已关闭的数据库上触发后台任务。
    const startupTimers: ReturnType<typeof setTimeout>[] = []
    // 就绪后执行启动维护（旧分片布局恢复 + 相册状态补齐），避免启动路径被整库/逐册 IO 拖住。
    startupTimers.push(
        setTimeout(() => {
            if (closing) {
                return
            }
            void runStartupMaintenance()
        }, 3500),
    )
    // 视频派生缓存按 mtime 后台回收：错峰到首屏请求之后，避免启动瞬间争抢磁盘。
    startupTimers.push(
        setTimeout(() => {
            if (closing) {
                return
            }
            void reclaimVideoCaches(options.dataDir).catch((error: unknown) => {
                logger.warn('Video derived cache reclamation failed', { error })
            })
        }, 5000),
    )
    // 孤儿媒体文件对账：只读求差集，结果进日志供人工确认；进一步推迟降低启动 IO 峰值。
    startupTimers.push(
        setTimeout(() => {
            if (closing) {
                return
            }
            void auditOrphanFiles(database, registeredAlbums, logger).catch((error: unknown) => {
                logger.warn('Orphan media file reconciliation failed', { error })
            })
        }, 9000),
    )
    // 内置路由模块：生命周期与引擎进程一致，直接注册到路由表（无模块宿主）。
    registerSystemRoutes(router, {
        startedAt,
        database,
        mediaCacheRoot,
        dbPath,
        options,
    })
    registerAlbumRoutes(router, {
        database,
        mediaSecret,
        options,
        logger,
        libraryEvents,
        // oxlint-disable-next-line typescript/unbound-method -- 读取器工厂返回的是闭包（不依赖 this）
        readAlbumSummary: reader.readAlbumSummary,
        readAlbumCounts,
        // oxlint-disable-next-line typescript/unbound-method -- 读取器工厂返回的是闭包（不依赖 this）
        linkedStatusOf: reader.linkedStatusOf,
        createLinkedAlbum,
        backfillLooseThumbs,
        unreadableLinkedAlbums: reader.unreadableAlbums,
        decodeAlbumCursor,
        escapeLike,
    })
    registerMediaRoutes(router, {
        options,
        database,
        taskCenter,
        launchAnalysis,
        launchWarm,
    })

    registerAssetRoutes(router, {
        database,
        mediaSecret,
        options,
        logger,
        libraryEvents,
        mediaCacheRoot,
        videoProbeCache,
        chromiumPlayableContainers,
        getVideoEncoder: () => videoEncoder,
        videoTranscodeQueue,
        resolveAssetFile,
        readCachedTotal,
        rememberCachedTotal,
        readQuery: (sql, args, signal) =>
            queryPool.run<Record<string, unknown>[]>(
                { kind: 'sql-query', payload: { dbPath, sql, args } },
                signal,
            ),
        invalidateTotalCache: () => {
            totalCache.clear()
        },
        // oxlint-disable-next-line typescript/unbound-method -- 读取器工厂返回的是闭包（不依赖 this）
        sweepLinkedAlbumsThrottled: reader.sweepLinkedAlbumsThrottled,
        refreshAlbumCounts,
        tagAssetsInBatch,
        renameAssetsInBatch,
        albumRootPathOf,
        decodeCursor,
        decodeLibraryCursor,
        LIBRARY_CURSOR_VERSION,
        parseTagIds,
        escapeLike,
    })
    registerGroupRoutes(router, {
        database,
        options,
        libraryEvents,
        toGroupSummary: (row) => toGroupSummary(row, mediaSecret),
    })
    registerExportRoutes(router, {
        database,
    })
    registerImportRoutes(router, {
        database,
        taskCenter,
        launchImport,
    })
    registerTaskRoutes(router, {
        taskCenter,
        launchExistingTask,
    })
    registerTagRoutes(router, {
        database,
    })
    registerSettingsRoutes(router, {
        options,
        logger,
    })

    // Pixiv 是引擎内置模块：启动即注册，不再作为外部模块按设置热装载。
    const disposePixiv = registerPixivModule({
        dataDir: options.dataDir,
        database,
        router,
        taskCenter,
        mediaSecret,
        readQuery: (sql, args, signal) =>
            queryPool.run<Record<string, unknown>[]>(
                { kind: 'sql-query', payload: { dbPath, sql, args: args ?? [] } },
                signal,
            ) as Promise<unknown[]>,
        logger,
        emit: (event) => options.events?.(event),
        registerTaskLauncher: (type, launcher) => {
            taskLaunchers.set(type, launcher)
            return () => {
                if (taskLaunchers.get(type) === launcher) {
                    taskLaunchers.delete(type)
                }
            }
        },
        onAlbumDeleted: (handler) => {
            albumDeletedListeners.add(handler)
            return () => {
                albumDeletedListeners.delete(handler)
            }
        },
        onAlbumUnlinked: (handler) => {
            albumUnlinkedListeners.add(handler)
            return () => {
                albumUnlinkedListeners.delete(handler)
            }
        },
    })
    /*
     * 自动续跑必须等 Pixiv 任务重启器登记完成：Pixiv 同步 / 补全等自有任务类型在注册阶段
     * 才登记重启器，提前续跑会因「引擎不认识该任务类型」而失败，用户的同步任务就再也接不上。
     */
    resumeInterruptedTasks()

    return {
        dataDir: options.dataDir,
        dbPath,
        handle: (envelope, options) => {
            const started = performance.now()
            return router.handle(envelope, options).finally(() => {
                const elapsed = performance.now() - started
                // 耗时四舍五入到 0.1ms，统一记录命令名与耗时。
                const cost = Math.round(elapsed * 10) / 10
                if (elapsed >= slowRequestThresholdMs) {
                    logger.warn(`Slow command ${envelope.command} ${cost.toFixed(1)}ms`)
                    return
                }
                // 成功请求记为 DEBUG：默认不落盘也不刷控制台，排查时用 PX_LOG_LEVEL=debug 打开。
                logger.debug(`${envelope.command} ${cost.toFixed(1)}ms`)
            })
        },
        checkpoint: () => {
            if (closing) {
                return
            }
            try {
                flushAlbumSyncOutbox(database)
                flushProfileIndex()
                database.handle.exec('PRAGMA wal_checkpoint(TRUNCATE)')
            } catch (error) {
                logger.warn('WAL checkpoint failed', error)
            }
        },
        close: () => {
            beginEngineShutdown()
            flushAlbumSyncOutbox(database)
            flushProfileIndex()
            closeEngineDatabases()
        },
        shutdown: async () => {
            beginEngineShutdown()
            // 等在途写库收敛（最多 5s）再关库，避免已落盘媒体成孤儿、import_items 状态残留（ENG-01）。
            let drained = false
            try {
                drained = await drainInFlight(5000)
            } catch (error) {
                logger.warn(
                    'Waiting for in-flight tasks failed',
                    error instanceof Error ? error.message : error,
                )
            }
            if (!drained) {
                // 仍有流水线写库：宁可保留连接随进程退出，也不在写入中途关闭数据库。
                logger.error(
                    'Shutdown timed out waiting for in-flight tasks; skipping database close',
                )
                return
            }
            flushAlbumSyncOutbox(database)
            flushProfileIndex()
            closeEngineDatabases()
        },
    }

    /**
     * 关闭引擎第一步（同步）：停延迟扫描、释放 Pixiv 模块、取消在途任务。
     *
     * @returns 无
     */
    function beginEngineShutdown(): void {
        if (engineShutdownStarted) {
            return
        }
        engineShutdownStarted = true
        closing = true
        for (const timer of startupTimers.splice(0)) {
            clearTimeout(timer)
        }
        if (libraryFlushTimer !== null) {
            clearTimeout(libraryFlushTimer)
            libraryFlushTimer = null
        }
        flushLibraryChanges()
        // 先取消延迟扫描，再停任务与关库：否则后台 sweep 会在库关闭后触发未处理拒绝。
        reader.dispose()
        // 释放 Pixiv 内置模块：撤销设置订阅、清理在线缓存与共享客户端，避免遗留定时器。
        disposePixiv()
        // 必须先停止任务再关库：取消信号会让导入/分析流水线在下一个检查点退出，
        // 避免回调在数据库关闭后继续写库导致异常或 WAL 未落盘。
        try {
            for (const status of ['pending', 'running', 'paused'] as const) {
                for (;;) {
                    const page = taskCenter.list({ status, limit: 200 })
                    if (page.items.length === 0) {
                        break
                    }
                    let changed = 0
                    for (const task of page.items) {
                        try {
                            if (taskCenter.cancel(task.id)) {
                                changed += 1
                            }
                        } catch {
                            // 单条取消失败不阻断其它任务清理。
                        }
                    }
                    if (changed === 0 || page.nextCursor === null) {
                        break
                    }
                }
            }
        } catch (error) {
            logger.warn(
                'Failed to stop tasks before shutdown',
                error instanceof Error ? error.message : error,
            )
        }
    }

    /**
     * 关闭引擎末步（同步）：冻结任务快照、终止子进程与线程池、关闭全部数据库。
     *
     * @returns 无
     */
    function closeEngineDatabases(): void {
        if (engineDatabasesClosed) {
            return
        }
        engineDatabasesClosed = true
        // 冻结任务快照后再关库：后台流水线的收尾只会读快照，不会写已关闭的数据库。
        taskCenter.close()
        // 转码子进程必须显式终止，否则引擎退出后仍会占着 ffmpeg 与半成品文件。
        videoTranscodeQueue.dispose()
        // 计算线程池没有定时器，但工作线程会持有文件句柄并阻止进程退出，需要显式终止。
        void hashPool.close()
        void analyzePool.close()
        void encodePool.close()
        void queryPool.close()
        closeAllAlbumDatabases()
        database.close()
        logger.info('app.db closed')
    }
}
