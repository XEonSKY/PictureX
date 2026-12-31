import { mkdirSync } from 'node:fs'
import { rename as renameFile, stat as statFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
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
import { nowSeconds } from './data/util/time'
import { DATA_LAYOUT_DIRS } from './data/util/data-layout'
import { registerPixivModule } from './domain/pixiv'
import { closeAllPixivCacheDatabases } from './domain/pixiv/cache-db'
import { stopProfileImageAccessFlush } from './domain/pixiv/profile-pack'
import { ensureLooseAlbum, populateLooseThumb } from './data/album/loose'
import { startAlbumAutoWatch } from './data/album/auto-watch'
import { openAppDatabase } from './data/database'
import { closeAllThumbsDatabases } from './data/database/thumbs'
import { createFileLogger } from './system/log'
import { createSystemMessage } from './system/messages'
import {
    bumpAlbumStoreRevision,
    closeAllAlbumStores,
    getAlbumRecord,
    listAlbumRecords,
    openAlbumStore,
} from './data/album'
import { cleanupStaleLocks, cleanupStaleWriteLocks, withAlbumRecordWriteLock } from './data/locks'
import { copyFileAndHash, hashFile } from './data/import'
import { createComputePool, createTaskCenter, isTerminalTaskStatus } from './data/jobs'
import { type ComputePoolLike, type ComputeTask } from './data/jobs'
import { type TaskSummary } from '../renderer/contracts'
import { analyzeAssetFile, countPendingAnalysis, resolveFfmpegPath } from './data/media'
import { renderThumbnail } from './data/media/image'
import { configureThumbRenderPool } from './data/media/thumbs/render'
import { compactThumbPacks } from './data/media/thumbs/gc'
import {
    VideoTranscodeQueue,
    detectAvailableEncoders,
    selectVideoEncoder,
    softwareEncoder,
    type VideoEncoderChoice,
    type VideoProbe,
} from './data/media/video'
import {
    closeAllVideoCacheConnections,
    startVideoAccessFlush,
    stopVideoAccessFlush,
} from './data/media/video/cache'
import { startThumbAccessFlush, stopThumbAccessFlush } from './data/media/thumbs/access-lru'
import { invalidateFdPool } from './data/io/fd-pool'
import { initializeActiveDeviceProfile } from './data/io/device-profile'
import { flushAlbumIndexJsonWrites } from './data/album/index-json'
import { cleanupOrphanCacheFiles } from './system/cache-maintenance'
import { ComputeBudget, withComputeBudget } from './compute/budget'
import { resolveTagIds, getGlobalTag, parseTagId } from './data/tags'
import { getSettingsStore } from './data/settings'
import { configureNetwork } from './data/net/proxy'
import { describeFetchError } from './data/net/errors'
import { registerSystemRoutes } from './domain/system.route.ts'
import { registerAlbumRoutes } from './domain/albums.route.ts'
import { registerAssetRoutes } from './domain/assets.route.ts'
import { registerGroupRoutes } from './domain/groups.route.ts'
import { registerExportRoutes } from './domain/exports.route.ts'
import { createQueryPool } from './query/query-pool'
import { registerImportRoutes } from './domain/imports.route.ts'
import { registerTaskRoutes } from './domain/tasks.route.ts'
import { registerTagRoutes } from './domain/tags.route.ts'
import { registerSettingsRoutes } from './domain/settings.route.ts'
import { createTaskOrchestrator } from './task-orchestrator'
import { thumbMediumSize } from '../renderer/contracts/thumbnail-sizes'
import { createEngineReader } from './kernel-read'
import { resolveAssetFile, toGroupSummary } from './media-resolve'
import {
    albumRootPathOf,
    assertValidAssetFilename,
    decodeAlbumCursor,
    decodeCursor,
    decodeLibraryCursor,
    escapeLike,
    parseTagIds,
    readDuplicateMode,
    seedSampleData,
} from './kernel-helpers'

/** 慢请求告警阈值（毫秒）：超过该耗时的请求记一条告警日志；设 5s 避免把代理超时当慢请求。 */
const slowRequestThresholdMs = 5000
/** 只有显式调试级别才为每个请求构造耗时日志字符串，生产热路径零格式化分配。 */
const debugRequestLogsEnabled = process.env['PX_LOG_LEVEL'] === 'debug'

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
    }
    /** 媒体 URL 签名密钥（由主进程直接注入，避免依赖进程环境变量） */
    mediaSecret?: string
    /** 应用版本号（由主进程直接注入） */
    appVersion?: string
    /** 是否校验响应契约（开发/测试或 PX_CONTRACT_CHECK=1 时打开，打包版关闭） */
    contractCheck?: boolean
    /**
     * 是否启用同进程只读查询 worker。
     *
     * Electron 宿主传 true，把全库图库/相册列表/标签聚合/分组扫描等粗粒度只读查询
     * 放到 worker_threads；测试与无构建产物环境默认 false，直接内联执行同一套查询函数。
     */
    queryWorkers?: boolean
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
    const dbPath = join(options.dataDir, 'app.db')
    const database = openAppDatabase(dbPath)
    if (options.seedSample) {
        seedSampleData(database, options.dataDir)
    }
    // 逻辑相册始终存在：即使还没有散装文件，相册列表里也能看到入口。
    ensureLooseAlbum(database, options.dataDir)
    const registeredAlbums = listAlbumRecords(database).filter((album) => album.path !== '')
    // 进程崩溃后残留的写入锁会让后续写入永久超时，启动时先清理可判定的陈旧锁。
    // 锁写在相册数据目录内，因此按数据目录清理，不再触碰媒体根。
    const cleanedWriteLocks = cleanupStaleWriteLocks(
        registeredAlbums
            .filter((album) => album.type === 'normal')
            .map((album) => join(album.path, '.px')),
    )
    if (cleanedWriteLocks > 0) {
        logger.warn(`Cleaned ${String(cleanedWriteLocks)} stale album write locks`)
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
    // DS-05/DS-06：派生缓存孤儿临时文件延后到启动后异步清理，避免阻塞首屏；
    // 仍在追加的新临时文件由 24 小时保留窗口保护。
    const orphanCleanupTimer = setTimeout(() => {
        void cleanupOrphanCacheFiles(mediaCacheRoot).catch(() => undefined)
    }, 2_500)
    orphanCleanupTimer.unref?.()
    // 视频转码串行执行：多路视频编码会把 CPU 吃满，拖慢渲染进程与协议响应。
    const videoTranscodeQueue = new VideoTranscodeQueue({
        // 首次真正需要转码时才解析 ffmpeg，启动期不做 spawnSync('-version')。
        ffmpegPath: () => resolveFfmpegPath(),
        logger,
    })
    // 视频编码器懒加载：首次转码请求才检测，结果就绪前先用软件编码，启动期不起子进程。
    let videoEncoder: VideoEncoderChoice = softwareEncoder
    let encoderDetectionStarted = false
    function detectVideoEncoderOnce(): VideoEncoderChoice {
        if (!encoderDetectionStarted) {
            encoderDetectionStarted = true
            void detectAvailableEncoders(resolveFfmpegPath())
                .then((available) => {
                    videoEncoder = selectVideoEncoder(available, process.env.PX_VIDEO_ENCODER)
                    logger.info(
                        videoEncoder.hardware
                            ? `视频转码启用硬件编码 ${videoEncoder.name}`
                            : `未检测到可用的硬件视频编码器，使用软件编码 ${videoEncoder.name}`,
                    )
                })
                .catch((error: unknown) => {
                    logger.warn('Video encoder detection failed; using software encoding', error)
                })
        }
        return videoEncoder
    }
    // 转码进度轮询会重复请求同一路由，探测结果按「路径 + 大小 + 修改时间」缓存，避免反复起 ffmpeg。
    /** 浏览器原生可直接播放的容器：探测不可用时按原文件直出。 */
    const chromiumPlayableContainers = new Set(['mp4', 'm4v', 'webm'])

    const videoProbeCache = new Map<string, VideoProbe>()
    const computeCores = Math.max(2, availableParallelism() - 1)
    // I-06：哈希/分析/编码共享同一个全局限额，不超过 cores-1；各池自己的容量只作为上限。
    const computeBudget = new ComputeBudget(computeCores)
    // HD-01：启动时按环境覆盖或一次小样本随机读延迟选择介质配置，
    // 再据此收紧哈希/分析/缩略图并发；后续读路径与 PRAGMA 读取同一活动配置。
    const deviceProfile = await initializeActiveDeviceProfile({ dataDir: options.dataDir })
    // 并发上限要为渲染进程留出核心：哈希与图像分析同时满载会把 IPC 与图片解码饿死，
    // 表现就是导入期间界面整体卡顿。哈希是纯 CPU 计算，4 路已能跑满磁盘读取。
    const hashPoolOptions = {
        size: Math.min(4, deviceProfile.importConcurrency, computeCores),
        workerFile: 'hash-worker.js',
        inline: (task: ComputeTask) => {
            const destinationPath = task.payload['destinationPath']
            const sourcePath = textValue(task.payload['path'])
            return typeof destinationPath === 'string'
                ? copyFileAndHash(sourcePath, destinationPath)
                : hashFile(sourcePath)
        },
        label: '哈希',
    }
    // 每个分析任务内部还有 sharp/libvips 的 4 条线程，因此这里限制为 2 路：
    // 2 × 4 = 8 线程，留出核心给渲染进程、缩略图协议与 IPC 请求。
    const analyzePoolOptions = {
        size: Math.min(2, deviceProfile.analysisConcurrency, computeCores),
        workerFile: 'analyze-worker.js',
        inline: (task: ComputeTask) => {
            const existingLarge = task.payload['existingLarge']
            return analyzeAssetFile({
                path: textValue(task.payload['path']),
                kind: task.payload['kind'] === 'video' ? 'video' : 'image',
                width: Number(task.payload['width'] ?? 0),
                height: Number(task.payload['height'] ?? 0),
                existingLarge: existingLarge instanceof Uint8Array ? existingLarge : undefined,
            })
        },
        label: '文件分析',
    }
    const rawHashPool: ComputePoolLike =
        options.computePools?.hash ?? createComputePool(hashPoolOptions)
    const rawAnalyzePool: ComputePoolLike =
        options.computePools?.analyze ?? createComputePool(analyzePoolOptions)
    const hashPool = withComputeBudget(rawHashPool, computeBudget)
    const analyzePool = withComputeBudget(rawAnalyzePool, computeBudget)
    // 缩略图按需生成与预热统一进编码 worker：主线程只做调度与 pack 写入，
    // worker 不可用或测试未构建产物时由 ComputePool 自动内联回退。
    const rawEncodePool: ComputePoolLike =
        options.computePools?.encode ??
        createComputePool({
            size: Math.min(
                6,
                computeCores,
                deviceProfile.kind === 'ssd' ? 6 : Math.max(1, deviceProfile.analysisConcurrency),
            ),
            workerFile: 'encode-worker.js',
            label: '缩略图编码',
            inline: async (task: ComputeTask) => {
                const data = await renderThumbnail(
                    String(task.payload['filePath']),
                    Number(task.payload['size'] ?? thumbMediumSize) as Parameters<
                        typeof renderThumbnail
                    >[1],
                    Number(task.payload['quality'] ?? 75),
                )
                return { data: new Uint8Array(data) }
            },
        })
    const encodePool = withComputeBudget(rawEncodePool, computeBudget)
    configureThumbRenderPool(encodePool)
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
    const { refreshAlbumCounts, launchAnalysis, launchImport, drainInFlight } =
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
     * 取代原 旧 core/hooks 全局总线：不再有全局事件表，模块通过内核注册的回调联动。
     */
    const albumDeletedListeners = new Set<(albumId: number) => void>()
    /** 相册解除关联的显式监听者；载荷只传相册 ID。 */
    const albumUnlinkedListeners = new Set<(albumId: number) => void>()
    /**
     * 通知全部相册删除监听者；单个监听器异常只记日志，不影响其余。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    function notifyAlbumDeleted(albumId: number): void {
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
    function notifyAlbumUnlinked(albumId: number): void {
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
    // 只读查询 worker：与主线程共用 executeQueryTask，worker 不可用时自动内联兜底。
    const queryPool = createQueryPool({
        enabled: options.queryWorkers === true,
        dataDir: options.dataDir,
        mediaSecret,
        inlineRuntime: { dataDir: options.dataDir, database, mediaSecret, reader },
        logger,
    })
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
    function backfillLooseThumbs(albumId: number): void {
        // 只取前 20 条主键与存储键，避免仅回填少量散装缩略图就全量加载整册。
        const files = openAlbumStore(database, albumId)
            .prepare(
                `SELECT file_id, storage_key FROM album_files
                 WHERE album_id = ? AND deleted_at IS NULL
                 ORDER BY file_id ASC LIMIT 20`,
            )
            .all(albumId) as { file_id: number; storage_key: string }[]
        for (const file of files) {
            populateLooseThumb({
                database,
                dataDir: options.dataDir,
                albumId,
                seq: Number(file.file_id),
                filePath: String(file.storage_key),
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
    function readAliveSeqs(albumId: number, seqs: number[]): { seq: number; ext: string }[] {
        const uniqueSeqs = [...new Set(seqs)]
        if (uniqueSeqs.length === 0) {
            return []
        }
        const store = openAlbumStore(database, albumId)
        return uniqueSeqs
            .flatMap((seq) => {
                const file = store.getFile(seq, false)
                if (file === undefined) {
                    return []
                }
                return [
                    {
                        seq,
                        ext: file.filename.includes('.')
                            ? file.filename.slice(file.filename.lastIndexOf('.'))
                            : '',
                    },
                ]
            })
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
        albumId: number,
        seqs: number[],
        tagIds: string[],
        mode: 'add' | 'remove' | 'replace',
    ): number {
        const uniqueTagIds = [...new Set(tagIds)]
        if (uniqueTagIds.length === 0) {
            return 0
        }
        const tagRows = uniqueTagIds
            .map((id) => getGlobalTag(database, id))
            .filter((tag): tag is NonNullable<typeof tag> => tag !== null)
            .sort((left, right) => left.nameKey.localeCompare(right.nameKey))
        if (tagRows.length === 0) {
            return 0
        }
        // 先整批把标签名解析成 ID：逐个资产调用会让「按名查找/创建」重复上千次。
        const resolvedTagIds = resolveTagIds(
            database,
            albumId,
            tagRows.map((row) => row.name),
        )
        const store = openAlbumStore(database, albumId)
        const assetRows = readAliveSeqs(albumId, seqs)
        const localTagIds = resolvedTagIds
            .map((id) => parseTagId(id, albumId))
            .filter((ref): ref is { albumId: number; tagId: number } => ref?.albumId === albumId)
            .map((ref) => ref.tagId)
        const targetTagIds = new Set(localTagIds)
        let affected = 0
        store.transaction(() => {
            for (const row of assetRows) {
                if (mode === 'add') {
                    for (const tagId of localTagIds) {
                        store.attachTag(row.seq, tagId, nowSeconds())
                    }
                } else if (mode === 'remove') {
                    for (const tagId of localTagIds) {
                        store.detachTag(row.seq, tagId)
                    }
                } else {
                    const existing = new Set(store.listFileTagIds(row.seq))
                    for (const tagId of existing) {
                        if (!targetTagIds.has(tagId)) {
                            store.detachTag(row.seq, tagId)
                        }
                    }
                    for (const tagId of targetTagIds) {
                        if (!existing.has(tagId)) {
                            store.attachTag(row.seq, tagId, nowSeconds())
                        }
                    }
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
    async function renameAssetsInBatch(
        albumId: number,
        seqs: number[],
        template: { prefix: string; start: number; pad: number },
    ): Promise<number> {
        // 与单文件重命名共用同一套字符约束：文件名只用于展示与识别，
        // 但任何路径分隔符/控制字符都会污染后续按 filename 的解析与导出。
        assertValidAssetFilename(template.prefix, '文件名前缀')
        const record = getAlbumRecord(database, albumId)
        if (!record || record.type !== 'normal') {
            throw new AppError('CONFLICT', '关联相册是只读引用，不支持批量重命名')
        }
        return withAlbumRecordWriteLock(database, albumId, async () => {
            const store = openAlbumStore(database, albumId)
            const ordered = [...new Set(seqs)].sort((left, right) => left - right)
            const files = new Map<number, NonNullable<ReturnType<typeof store.getFile>>>()
            for (const seq of ordered) {
                const file = store.getFile(seq, false)
                if (file !== undefined) {
                    files.set(seq, file)
                }
            }
            let updated = 0
            const plan: { seq: number; oldPath: string; newPath: string; nextKey: string }[] = []
            const pathExists = async (target: string): Promise<boolean> => {
                try {
                    await statFile(target)
                    return true
                } catch {
                    return false
                }
            }
            for (const [index, seq] of ordered.entries()) {
                const file = files.get(seq)
                if (!file) {
                    continue
                }
                const rawExt = file.filename.includes('.')
                    ? file.filename.slice(file.filename.lastIndexOf('.'))
                    : ''
                const serial = String(template.start + index).padStart(template.pad, '0')
                const nextKey = `${template.prefix}${serial}${rawExt}`
                if (nextKey === file.storage_key) {
                    updated += 1
                    continue
                }
                const oldPath = join(record.path, file.storage_key)
                const newPath = join(record.path, nextKey)
                const [targetExists, sourceExists] = await Promise.all([
                    pathExists(newPath),
                    pathExists(oldPath),
                ])
                if (targetExists || !sourceExists) {
                    continue
                }
                plan.push({ seq, oldPath, newPath, nextKey })
            }
            const moved: { oldPath: string; newPath: string }[] = []
            try {
                for (const item of plan) {
                    await renameFile(item.oldPath, item.newPath)
                    moved.push({ oldPath: item.oldPath, newPath: item.newPath })
                }
                store.transaction(() => {
                    for (const item of plan) {
                        store.updateFile(item.seq, { storage_key: item.nextKey })
                    }
                })
                updated += plan.length
            } catch (error) {
                for (const item of moved.reverse()) {
                    try {
                        await renameFile(item.newPath, item.oldPath)
                    } catch (rollbackError) {
                        logger.warn('Failed to roll back renamed asset file', {
                            albumId,
                            error:
                                rollbackError instanceof Error
                                    ? rollbackError.message
                                    : String(rollbackError),
                        })
                    }
                }
                throw error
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
        'pixiv-download': 'message.task.type.pixivDownload',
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
        if (!task) {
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
                    const launched = launchExistingTask(task)
                    if (launched.status === 'failed') {
                        logger.warn('Auto-resume failed', {
                            taskId: task.id,
                            type: task.type,
                            error: launched.errorCode ?? '任务启动失败',
                        })
                    } else {
                        logger.info('Resumed task automatically', {
                            taskId: task.id,
                            type: task.type,
                        })
                    }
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
     * 启动后分批检查各相册的待分析资产，并在后台自动补齐缩略图与 pHash。
     *
     * 每处理一个相册让出一次事件循环，避免大库在启动时集中扫描卡住界面；
     * 已有排队/运行/暂停中的分析任务时不重复创建，应用关闭时由清理函数取消定时器。
     *
     * @returns 无
     */
    function schedulePendingAlbumAnalysis(): void {
        if (!initialSettings.autoResumeTasks || closing) {
            return
        }
        const records = listAlbumRecords(database)
        let index = 0
        const step = (): void => {
            analysisScheduleTimer = null
            if (closing) {
                return
            }
            let delayMs = 0
            while (index < records.length) {
                const record = records[index]
                index += 1
                if (!record) {
                    continue
                }
                try {
                    const active = taskCenter
                        .list({ albumId: record.album_id, limit: 50 })
                        .items.some(
                            (item) =>
                                item.type === 'analyze' &&
                                (item.status === 'pending' ||
                                    item.status === 'running' ||
                                    item.status === 'paused'),
                        )
                    if (active) {
                        continue
                    }
                    const pending = countPendingAnalysis(database, record.album_id, mediaCacheRoot)
                    if (pending === 0) {
                        continue
                    }
                    const task = taskCenter.create({
                        type: 'analyze',
                        albumId: record.album_id,
                        payload: { source: 'startup' },
                    })
                    launchAnalysis(task)
                    logger.info('Pending album analysis scheduled', {
                        albumId: record.album_id,
                        pending,
                    })
                } catch (error) {
                    logger.warn('Pending album analysis scheduling failed', {
                        albumId: record.album_id,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
                // 一个相册一次调度后让出事件循环，避免多个大相册连续扫描阻塞窗口。
                delayMs = 80
                break
            }
            if (closing || index >= records.length) {
                return
            }
            analysisScheduleTimer = setTimeout(step, delayMs)
            analysisScheduleTimer.unref?.()
        }
        // 等首屏与在线数据先加载完成，再开始后台分析。
        analysisScheduleTimer = setTimeout(step, 2_000)
        analysisScheduleTimer.unref?.()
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
            albumId: number
            seqs: Set<number>
        }
    >()
    let libraryFlushTimer: ReturnType<typeof setTimeout> | null = null
    let resumeScheduleTimer: ReturnType<typeof setTimeout> | null = null
    let linkedSweepTimer: ReturnType<typeof setTimeout> | null = null
    let thumbGcTimer: ReturnType<typeof setTimeout> | null = null
    /** 启动后待分析相册调度定时器。 */
    let analysisScheduleTimer: ReturnType<typeof setTimeout> | null = null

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
        albumId: number,
        seqs: readonly number[],
    ): void {
        bumpAlbumStoreRevision(albumId)
        const key = `${kind}\u0000${String(albumId)}`
        let pending = pendingLibraryChanges.get(key)
        if (!pending) {
            pending = { kind, albumId, seqs: new Set<number>() }
            pendingLibraryChanges.set(key, pending)
        }
        for (const seq of seqs) {
            pending.seqs.add(seq)
        }
        if (libraryFlushTimer === null) {
            // R-13：200ms 窗口合并同相册同类型事件，批量删除/恢复不会让渲染层反复整页刷新。
            libraryFlushTimer = setTimeout(flushLibraryChanges, 200)
            libraryFlushTimer.unref?.()
        }
    }

    /**
     * 核心写操作对渲染层与内置模块的显式回调集合。
     *
     * 取代原 旧 core/hooks 全局总线：路由与读取器不再发全局事件，
     * 而是调用引擎注入的这几个回调。相册删除 / 解绑额外通知内置模块（Pixiv）清理自有表。
     */
    const libraryEvents = {
        assetWritten: (albumId: number, seq: number): void => {
            forwardLibraryChange('asset.written', albumId, [seq])
        },
        assetDeleted: (albumId: number, seq: number): void => {
            forwardLibraryChange('asset.deleted', albumId, [seq])
        },
        assetRestored: (albumId: number, seq: number): void => {
            forwardLibraryChange('asset.restored', albumId, [seq])
        },
        assetField: (albumId: number, seq: number): void => {
            forwardLibraryChange('asset.field', albumId, [seq])
        },
        assetPurged: (albumId: number, seqs: readonly number[]): void => {
            forwardLibraryChange('asset.purged', albumId, seqs)
        },
        assetsWritten: (albumId: number, seqs: readonly number[]): void => {
            forwardLibraryChange('asset.written', albumId, seqs)
        },
        albumDeleted: (albumId: number): void => {
            forwardLibraryChange('album.deleted', albumId, [])
            notifyAlbumDeleted(albumId)
        },
        albumUpdated: (albumId: number): void => {
            forwardLibraryChange('album.updated', albumId, [])
        },
        albumUnlinked: (albumId: number): void => {
            notifyAlbumUnlinked(albumId)
        },
    }
    let stopAlbumAutoWatch: (() => void) | null = null
    let autoWatchTimer: ReturnType<typeof setTimeout> | null = null
    /**
     * 延后启动相册自动监听：首次 reconcile 会为每个相册建立 watcher 并补齐队列，
     * 属于后台收敛工作，不应抢占引擎启动与首屏窗口创建。
     */
    autoWatchTimer = setTimeout(() => {
        autoWatchTimer = null
        if (closing) {
            return
        }
        stopAlbumAutoWatch = startAlbumAutoWatch({
            database,
            logger,
            isBusy: () =>
                taskCenter
                    .list({ limit: 100 })
                    .items.some(
                        (item) =>
                            item.status === 'running' &&
                            (item.type === 'import' || item.type === 'analyze'),
                    ),
            onChanged: (albumId, changed) => {
                libraryEvents.albumUpdated(albumId)
                const changedAlbum = getAlbumRecord(database, albumId)
                if (changedAlbum?.type === 'normal' && changedAlbum.path) {
                    try {
                        refreshAlbumCounts(albumId, changedAlbum.path)
                    } catch (error) {
                        logger.warn('Failed to refresh album metadata after auto-sync', {
                            albumId,
                            error: error instanceof Error ? error.message : String(error),
                        })
                    }
                }
                if (changed.added > 0 || changed.modified > 0) {
                    const active = taskCenter
                        .list({ albumId, limit: 50 })
                        .items.find(
                            (item) =>
                                item.type === 'analyze' &&
                                (item.status === 'pending' ||
                                    item.status === 'running' ||
                                    item.status === 'paused'),
                        )
                    if (!active) {
                        const task = taskCenter.create({
                            type: 'analyze',
                            albumId,
                            payload: { source: 'watch' },
                        })
                        launchAnalysis(task)
                    }
                }
            },
        })
    }, 1_500)
    autoWatchTimer.unref?.()

    options.events?.({ type: 'engine.ready', seq: 1, pid: process.pid })
    // 内置路由模块：生命周期与内核一致，直接注册到路由表（无模块宿主）。
    registerSystemRoutes(router, {
        startedAt,
        database,
        mediaCacheRoot,
        dbPath,
        options,
    })
    registerAlbumRoutes(router, {
        database,
        taskCenter,
        launchAnalysis,
        mediaSecret,
        options,
        logger,
        libraryEvents,
        // oxlint-disable-next-line typescript/unbound-method -- 读取器工厂返回的是闭包（不依赖 this）
        readAlbumSummary: reader.readAlbumSummary,
        // oxlint-disable-next-line typescript/unbound-method -- 读取器工厂返回的是闭包（不依赖 this）
        linkedStatusOf: reader.linkedStatusOf,
        backfillLooseThumbs,
        unreadableLinkedAlbums: reader.unreadableAlbums,
        decodeAlbumCursor,
        escapeLike,
        queryPool,
    })
    registerAssetRoutes(router, {
        database,
        mediaSecret,
        options,
        logger,
        libraryEvents,
        taskCenter,
        launchAnalysis,
        mediaCacheRoot,
        videoProbeCache,
        chromiumPlayableContainers,
        getVideoEncoder: detectVideoEncoderOnce,
        videoTranscodeQueue,
        resolveAssetFile,
        readCachedTotal,
        rememberCachedTotal,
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
        parseTagIds,
        escapeLike,
        queryPool,
    })
    registerGroupRoutes(router, {
        database,
        options,
        libraryEvents,
        toGroupSummary: (row) => toGroupSummary(row, mediaSecret),
        queryPool,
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
        queryPool,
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
        queryPool,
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
        onAssetsWritten: (albumId, seqs) => {
            libraryEvents.assetsWritten(albumId, seqs)
        },
    })
    /*
     * 自动续跑必须等 Pixiv 任务重启器登记完成：Pixiv 同步 / 补全等自有任务类型在注册阶段
     * 才登记重启器，提前续跑会因「引擎不认识该任务类型」而失败，用户的同步任务就再也接不上。
     */
    // 自动续跑与分析补全延后到首屏空闲之后执行；默认关闭时 resumeInterruptedTasks 会立即返回。
    resumeScheduleTimer = setTimeout(() => {
        resumeScheduleTimer = null
        if (closing) {
            return
        }
        resumeInterruptedTasks()
        schedulePendingAlbumAnalysis()
    }, 3_000)
    resumeScheduleTimer.unref?.()
    // 关联相册失效清理移出首次图库请求：启动后空闲分片扫描，不阻塞首帧。
    linkedSweepTimer = setTimeout(() => {
        linkedSweepTimer = null
        if (!closing) {
            void reader.sweepLinkedAlbumsThrottled()
        }
    }, 5_000)
    linkedSweepTimer.unref?.()
    // 后台 GC 延迟到启动一分钟后，一次性按阈值回收删除留下的死字节，不在删除/首屏路径同步重写。
    thumbGcTimer = setTimeout(() => {
        thumbGcTimer = null
        if (!closing) {
            void compactThumbPacks(options.dataDir).catch((error: unknown) => {
                logger.warn('Background thumb pack compaction failed', error)
            })
        }
    }, 60_000)
    thumbGcTimer.unref?.()
    startThumbAccessFlush()
    startVideoAccessFlush()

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
                if (debugRequestLogsEnabled) {
                    logger.debug(`${envelope.command} ${cost.toFixed(1)}ms`)
                }
            })
        },
        checkpoint: () => {
            // 所有持久化写入均已同步提交，无需额外刷盘。
        },
        close: () => {
            beginEngineShutdown()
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
            // 先停掉只读查询 worker，避免数据目录切换/迁移时旧 worker 仍持有文件句柄。
            await queryPool.close()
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
        if (analysisScheduleTimer !== null) {
            clearTimeout(analysisScheduleTimer)
            analysisScheduleTimer = null
        }
        if (libraryFlushTimer !== null) {
            clearTimeout(libraryFlushTimer)
            libraryFlushTimer = null
        }
        if (resumeScheduleTimer !== null) {
            clearTimeout(resumeScheduleTimer)
            resumeScheduleTimer = null
        }
        if (linkedSweepTimer !== null) {
            clearTimeout(linkedSweepTimer)
            linkedSweepTimer = null
        }
        if (thumbGcTimer !== null) {
            clearTimeout(thumbGcTimer)
            thumbGcTimer = null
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
        void queryPool.close()
        if (autoWatchTimer !== null) {
            clearTimeout(autoWatchTimer)
            autoWatchTimer = null
        }
        stopAlbumAutoWatch?.()
        // 冻结任务快照后再关库：后台流水线的收尾只会读快照，不会写已关闭的数据库。
        taskCenter.close()
        // 转码子进程必须显式终止，否则引擎退出后仍会占着 ffmpeg 与半成品文件。
        videoTranscodeQueue.dispose()
        // 计算线程池没有定时器，但工作线程会持有文件句柄并阻止进程退出，需要显式终止。
        void hashPool.close()
        void analyzePool.close()
        void encodePool.close()
        stopThumbAccessFlush()
        stopVideoAccessFlush()
        flushAlbumIndexJsonWrites()
        void invalidateFdPool()
        closeAllAlbumStores()
        closeAllThumbsDatabases()
        stopProfileImageAccessFlush()
        closeAllPixivCacheDatabases()
        closeAllVideoCacheConnections()
        database.close()
        logger.info('app.db closed')
    }
}
