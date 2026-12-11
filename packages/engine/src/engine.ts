import { mkdirSync, existsSync, rmSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'
import {
    AppError,
    createRouter,
    encodeSystemMessageText,
    type EngineEvent,
    type RequestEnvelope,
    type ResponseEnvelope,
} from '@picturex/contracts'
import type { EnginePluginContext, ExternalEnginePlugin } from '@picturex/plugin-api'
import type { PluginManifest } from '@picturex/contracts'
import { createPluginManager, type BuiltinPluginHandle } from './plugins/manager'
import { createPluginHost, setRuntimeLogger, type PluginHost } from '@picturex/runtime'
import { LruMap, setCoreLogger } from '@picturex/core/utils'
import { on } from '@picturex/core/hooks'
import { type ThumbTier } from './asset-rows'
import { linkFolder } from '@picturex/core/album/linked'
import { ensureLooseAlbum, populateLooseThumb } from '@picturex/core/album/loose'
import { openAppDatabase } from '@picturex/core/db'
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
} from '@picturex/core/album'
import { generateAlbumId, getOrCreateMachineId } from '@picturex/core/id'
import { cleanupStaleLocks, cleanupStaleWriteLocks } from '@picturex/core/locks'
import { hashFile } from '@picturex/core/import'
import { createComputePool, createTaskCenter, isTerminalTaskStatus } from '@picturex/core/jobs'
import { type ComputeTask } from '@picturex/core/jobs'
import { type TaskSummary } from '@picturex/contracts'
import { analyzeAssetFile, resolveFfmpegPath } from '@picturex/core/media'
import {
    VideoTranscodeQueue,
    detectAvailableEncoders,
    selectVideoEncoder,
    softwareEncoder,
    type VideoEncoderChoice,
    type VideoProbe,
} from '@picturex/core/media/video'
import {
    applyAssetTagIds,
    mergeAssetTagIds,
    removeAssetTagIds,
    resolveTagIds,
    normalizeTagStore,
} from '@picturex/core/tags'
import { getSettingsStore } from '@picturex/core/settings'
import { configureNetwork } from '@picturex/core/net/proxy'
import { configureMirror } from '@picturex/core/net/mirror'
import { describeFetchError } from '@picturex/core/net/errors'
import { registerSystemRoutes } from './routes/system'
import { registerAlbumRoutes } from './routes/albums'
import { registerAssetRoutes } from './routes/assets'
import { registerGroupRoutes } from './routes/groups'
import { registerExportRoutes } from './routes/exports'
import { registerImportRoutes } from './routes/imports'
import { registerTaskRoutes } from './routes/tasks'
import { registerAiRoutes } from './routes/ai'
import { createRoutePlugin } from './plugins/route-plugin'
import { registerTagRoutes } from './routes/tags'
import { registerSettingsRoutes } from './routes/settings'
import { createTaskOrchestrator } from './task-orchestrator'
import { albumCountColumns, createEngineReader, type AlbumSummaryView } from './engine-read'
import { configureInferenceLogging } from './ai/device'
import { resolveAssetFile, toGroupSummary } from './engine-media'
import { migrateLegacyAlbumData } from './system/migrate'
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
} from './helpers'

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
    /**
     * 外部插件定义。
     *
     * 引擎不 import 任何插件实现；组合根按需传入，引擎按设置热装载与卸载。
     */
    externalPlugins?: readonly ExternalEnginePlugin[]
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
        envelope: RequestEnvelope,
        options?: { signal?: AbortSignal },
    ) => Promise<ResponseEnvelope<unknown>>
    /** 关闭数据库连接 */
    close: () => void
    /** Cordis 插件宿主 */
    readonly plugins: PluginHost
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
    configureInferenceLogging((message) => logger.warn(message))
    configureNetwork(initialSettings)
    configureMirror(initialSettings)
    // 宿主不承载业务：只提供上下文、配置、日志与插件注册表，具体能力由插件装载。
    // 统一日志出口：core / runtime 的默认 console 适配器由宿主接管，落盘与脱敏都走同一实现。
    setCoreLogger(logger)
    setRuntimeLogger(logger)
    const pluginHost = createPluginHost({ config: settingsStore, logger })
    await pluginHost.start()
    /** 引擎是否正在关闭：关闭后导入流水线不再收尾，避免在已关闭的数据库上继续写库。 */
    let closing = false
    const startedAt = Date.now()
    mkdirSync(options.dataDir, { recursive: true })
    const dbPath = join(options.dataDir, 'app.db')
    const database = openAppDatabase(dbPath)
    // 历史版本按相册存放标签，这里统一到全局表并重建各相册缓存。
    normalizeTagStore(database)
    if (options.seedSample) {
        seedSampleData(database)
    } else {
        database.transaction(() => {
            database
                .prepare(
                    "DELETE FROM assets WHERE album_id IN (SELECT id FROM albums WHERE root_path = '')",
                )
                .run()
            database.prepare("DELETE FROM albums WHERE root_path = ''").run()
        })
    }
    // 逻辑相册始终存在：即使还没有散装文件，相册列表里也能看到入口。
    ensureLooseAlbum(database, options.dataDir)
    // 0.1.0 → 当前结构的就地迁移：多库布局、回收站文件、向量库。幂等且不阻断启动。
    const migration = migrateLegacyAlbumData({
        database,
        warn: (message, detail) => logger.warn(message, detail),
    })
    if (migration.migratedAlbums > 0) {
        logger.info('Migrated 0.1.0 album data', migration)
    }
    if (migration.failed > 0) {
        logger.warn(`有 ${String(migration.failed)} 个相册迁移失败，已跳过`, migration)
    }
    const registeredAlbums = database
        .prepare("SELECT id, root_path, data_dir FROM albums WHERE root_path <> ''")
        .all() as { id: string; root_path: string; data_dir: string }[]
    // 进程崩溃后残留的写入锁会让后续写入永久超时，启动时先清理可判定的陈旧锁。
    // 锁写在相册数据目录内，因此按数据目录清理，不再触碰媒体根。
    const cleanedWriteLocks = cleanupStaleWriteLocks(
        registeredAlbums.map((album) =>
            album.data_dir.length > 0 ? album.data_dir : join(album.root_path, '.px'),
        ),
    )
    if (cleanedWriteLocks > 0) {
        logger.warn(`已清理 ${String(cleanedWriteLocks)} 个陈旧相册写入锁`)
    }
    /**
     * 后台补齐已登记相册的索引与状态。
     *
     * 启动时不再同步遍历全部相册：相册数量多或位于慢盘上时，这一步会把
     * engine.ready 拖后数秒。首屏只需要相册列表，状态可以在就绪后逐册补齐。
     *
     * @returns 无
     */
    function refreshRegisteredAlbums(): void {
        for (const album of registeredAlbums) {
            if (closing) {
                return
            }
            try {
                // 运行时索引为空时，从相册自己的数据库恢复内容；随后刷新状态。
                importAlbumDatabase(database, album.id)
                syncAlbumMeta(database, album.id)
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
        }
    }
    const mediaSecret = process.env['PX_MEDIA_SECRET'] ?? randomBytes(32).toString('hex')
    const taskCenter = createTaskCenter({
        database,
        events: (event) => {
            if (event.type === 'task.progress') {
                options.events?.({
                    type: 'task.progress',
                    seq: event.seq,
                    taskId: event.taskId,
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
                status: event.status,
            })
            if (!closing) {
                recordTaskMessage(event.taskId, event.status)
            }
        },
    })
    const recovered = taskCenter.recover()
    if (recovered > 0) {
        logger.warn(`已中断 ${String(recovered)} 个未完成任务`)
    }
    const cleanedAlbumLocks = cleanupStaleLocks(database)
    if (cleanedAlbumLocks > 0) {
        logger.warn(`已清理 ${String(cleanedAlbumLocks)} 个超时相册锁`)
    }
    // 外部插件登记的任务重启逻辑；引擎不感知具体任务类型。
    const externalTaskLaunchers = new Map<string, (task: TaskSummary) => void>()
    const mediaCacheRoot = join(options.dataDir, 'cache')
    // 视频转码串行执行：多路 x264 会把 CPU 吃满，拖慢渲染进程与协议响应。
    const videoTranscodeQueue = new VideoTranscodeQueue({
        ffmpegPath: resolveFfmpegPath(),
        logger,
    })
    // 视频编码器懒加载：启动后检测一次可用编码器，检测结果就绪前先用软件编码，
    // 不阻塞启动，也不让首个视频请求等待 ffmpeg 探测。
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
    const hashPool = createComputePool({
        size: Math.min(4, computeCores),
        workerFile: 'hash-worker.js',
        inline: (task: ComputeTask) => hashFile(String(task.payload['path'] ?? '')),
        label: '哈希',
    })
    // 每个分析任务内部还有 sharp/libvips 的 4 条线程，因此这里限制为 2 路：
    // 2 × 4 = 8 线程，留出核心给渲染进程、缩略图协议与 IPC 请求。
    const analyzePool = createComputePool({
        size: Math.min(2, computeCores),
        workerFile: 'analyze-worker.js',
        inline: (task: ComputeTask) =>
            analyzeAssetFile({
                path: String(task.payload['path'] ?? ''),
                kind: task.payload['kind'] === 'video' ? 'video' : 'image',
                width: Number(task.payload['width'] ?? 0),
                height: Number(task.payload['height'] ?? 0),
            }),
        label: '资产分析',
    })
    logger.info('app.db opened', { dbPath })

    // 路由内抛出的非 AppError 异常由 router 统一兜底并降级为 INTERNAL，无需逐路由重复 try/catch。
    const router = createRouter({
        onUnknownError: (error, request) => {
            logger.error('Unhandled request error', {
                method: request.method,
                path: request.path,
                error: error instanceof Error ? (error.stack ?? error.message) : String(error),
                // 只有 "fetch failed" 的日志无法定位 DNS / 代理 / 证书，这里补上真实原因。
                detail: describeFetchError(error),
            })
        },
    })
    // 任务编排抽成独立工厂：导入/分析/索引/预热/模型下载只依赖显式注入的资源，
    // 引擎主体不再用巨型闭包承载后台流水线。
    const {
        refreshAlbumCounts,
        resolveRuntimeDeviceName,
        launchAnalysis,
        launchImport,
        launchIndex,
        launchWarm,
        launchModelDownload,
    } = createTaskOrchestrator({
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

    const reader = createEngineReader({ database, mediaSecret, logger })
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
            .prepare('SELECT id FROM albums WHERE root_path = ?')
            .get(target) as { id: string } | undefined
        if (registered) {
            database
                .prepare(
                    'UPDATE albums SET name = ?, last_opened_at = ?, last_synced_at = ? WHERE id = ?',
                )
                .run(body.name.trim(), Date.now(), Date.now(), registered.id)
            await linkFolder({
                database,
                albumId: registered.id,
                root: target,
                deviceId: getOrCreateMachineId(options.dataDir),
            })
            importAlbumDatabase(database, registered.id)
            logger.info('Re-linked existing album', { albumId: registered.id, root: target })
            return reader.readAlbumSummary(registered.id)
        }
        const embedded = existsSync(join(target, '.px', 'album.json'))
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
                        Date.now(),
                        Date.now(),
                        registeredById.id,
                    )
                await linkFolder({
                    database,
                    albumId: registeredById.id,
                    root: target,
                    deviceId: getOrCreateMachineId(options.dataDir),
                })
                importAlbumDatabase(database, registeredById.id)
                logger.info('Re-linked existing album by embedded manifest', {
                    albumId: registeredById.id,
                    root: target,
                })
                return reader.readAlbumSummary(registeredById.id)
            }
        }
        const albumId = embeddedPackage ? embeddedPackage.manifest.id : generateAlbumId()
        const now = Date.now()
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
            await linkFolder({
                database,
                albumId,
                root: target,
                deviceId: getOrCreateMachineId(options.dataDir),
            })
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
    const albumCountTtlMs = 1_000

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
        const placeholders = uniqueSeqs.map(() => '?').join(', ')
        return database
            .prepare(
                `SELECT seq, ext FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})
                 ORDER BY seq ASC`,
            )
            .all(albumId, ...uniqueSeqs) as { seq: number; ext: string }[]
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
        // 单条 UPDATE + CASE 批量落库，避免逐行往返。
        const cases = targets.map(() => 'WHEN ? THEN ?').join(' ')
        const where = targets.map(() => '?').join(', ')
        const args: (string | number)[] = []
        for (const target of targets) {
            args.push(target.seq, target.filename)
        }
        args.push(albumId, ...targets.map((target) => target.seq))
        const result = database
            .prepare(
                `UPDATE assets SET filename = CASE seq ${cases} ELSE filename END
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${where})`,
            )
            .run(...args)
        return Number(result.changes)
    }

    /** 任务类型的中文名，用于系统消息标题。 */
    /** 任务类型对应的文案键；未知类型按原样展示类型名。 */
    const taskTypeMessageKeys: Record<string, string> = {
        import: 'message.task.type.import',
        analyze: 'message.task.type.analyze',
        'pixiv-sync': 'message.task.type.pixivSync',
        'pixiv-restore': 'message.task.type.pixivRestore',
        'pixiv-library-sync': 'message.task.type.pixivLibrarySync',
        'pixiv-fill': 'message.task.type.pixivFill',
        'model-download': 'message.task.type.modelDownload',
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
        let interrupted: TaskSummary[]
        try {
            interrupted = taskCenter.list({ status: 'interrupted', limit: 100 }).items
        } catch (error) {
            logger.warn(
                'Failed to read resumable tasks',
                error instanceof Error ? error.message : error,
            )
            return
        }
        for (const task of interrupted) {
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
        if (task.type === 'model-download') {
            const payload = task.payload as { modelId?: unknown; fileId?: unknown } | null
            if (typeof payload?.modelId !== 'string') {
                throw new AppError('CONFLICT', '模型任务缺少模型信息')
            }
            const fileId = typeof payload.fileId === 'string' ? payload.fileId : undefined
            launchModelDownload(task.id, payload.modelId, fileId)
            return taskCenter.get(task.id) ?? task
        }
        // 外部插件可自行登记任务重启逻辑；引擎不认识具体任务类型。
        const externalLauncher = externalTaskLaunchers.get(task.type)
        if (externalLauncher) {
            externalLauncher(task)
            return taskCenter.get(task.id) ?? task
        }
        if (task.type === 'index') {
            if (!task.albumId) {
                throw new AppError('CONFLICT', '索引任务缺少相册')
            }
            launchIndex(task.id, task.albumId)
            return taskCenter.get(task.id) ?? task
        }
        throw new AppError('CONFLICT', '该任务不支持重新开始')
    }

    /**
     * 图库变更事件序号：只用于事件流排序，与任务事件各自独立计数。
     */
    let libraryEventSeq = 0
    const unsubscribeLibraryEvents = [
        on('asset.written', ({ albumId, seq }) => {
            forwardLibraryChange('asset.written', albumId, [seq])
        }),
        on('asset.deleted', ({ albumId, seq }) => {
            forwardLibraryChange('asset.deleted', albumId, [seq])
        }),
        on('asset.restored', ({ albumId, seq }) => {
            forwardLibraryChange('asset.restored', albumId, [seq])
        }),
        on('asset.field', ({ albumId, seq }) => {
            forwardLibraryChange('asset.field', albumId, [seq])
        }),
        on('asset.purged', ({ albumId, seqs }) => {
            forwardLibraryChange('asset.purged', albumId, seqs)
        }),
        on('album.deleted', ({ albumId }) => {
            forwardLibraryChange('album.deleted', albumId, [])
        }),
    ]

    /**
     * 把核心写事件转成渲染层关心的图库变更事件。
     *
     * @param kind 变更类型
     * @param albumId 相册 ID
     * @param seqs 涉及的资产序号
     * @returns 无
     */
    function forwardLibraryChange(
        kind:
            | 'asset.written'
            | 'asset.deleted'
            | 'asset.restored'
            | 'asset.purged'
            | 'asset.field'
            | 'album.deleted',
        albumId: string,
        seqs: readonly number[],
    ): void {
        libraryEventSeq += 1
        options.events?.({ type: 'library.changed', seq: libraryEventSeq, kind, albumId, seqs })
    }

    options.events?.({ type: 'engine.ready', seq: 1, pid: process.pid })
    // 就绪后再补齐相册状态，避免启动路径被逐册 IO 拖住。
    setTimeout(refreshRegisteredAlbums, 0)
    await pluginHost.use(
        createRoutePlugin({
            id: 'system',
            name: '系统接口',
            description: '系统状态与运行信息',
            register: () => {
                registerSystemRoutes(router, {
                    startedAt,
                    database,
                    mediaCacheRoot,
                    dbPath,
                    options,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'albums',
            name: '相册',
            description: '相册增删改查与封面',
            register: () => {
                registerAlbumRoutes(router, {
                    database,
                    mediaSecret,
                    options,
                    logger,
                    readAlbumSummary: reader.readAlbumSummary,
                    readAlbumCounts,
                    linkedStatusOf: reader.linkedStatusOf,
                    createLinkedAlbum,
                    backfillLooseThumbs,
                    unreadableLinkedAlbums: reader.unreadableAlbums,
                    decodeAlbumCursor,
                    escapeLike,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'assets',
            name: '资产',
            description: '资产查询、媒体与缩略图',
            register: () => {
                registerAssetRoutes(router, {
                    database,
                    mediaSecret,
                    options,
                    logger,
                    mediaCacheRoot,
                    videoProbeCache,
                    chromiumPlayableContainers,
                    videoEncoder,
                    videoTranscodeQueue,
                    resolveAssetFile,
                    readCachedTotal,
                    invalidateTotalCache: () => {
                        totalCache.clear()
                    },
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
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'groups',
            name: '分组',
            description: '分组管理',
            register: () => {
                registerGroupRoutes(router, {
                    database,
                    options,
                    toGroupSummary: (row) => toGroupSummary(row, mediaSecret),
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'exports',
            name: '导出',
            description: '相册导出',
            register: () => {
                registerExportRoutes(router, {
                    database,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'imports',
            name: '导入',
            description: '目录导入与进度',
            register: () => {
                registerImportRoutes(router, {
                    database,
                    taskCenter,
                    launchImport,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'tasks',
            name: '任务中心',
            description: '任务状态与取消',
            register: () => {
                registerTaskRoutes(router, {
                    taskCenter,
                    launchExistingTask,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'ai',
            name: 'AI 打标',
            description: 'AI 打标与模型管理',
            register: () => {
                registerAiRoutes(router, {
                    options,
                    database,
                    taskCenter,
                    resolveRuntimeDeviceName,
                    launchIndex,
                    launchAnalysis,
                    launchModelDownload,
                    launchWarm,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'tags',
            name: '标签',
            description: '标签管理',
            register: () => {
                registerTagRoutes(router, {
                    database,
                })
            },
        }),
    )
    await pluginHost.use(
        createRoutePlugin({
            id: 'settings',
            name: '设置',
            description: '设置读写',
            register: () => {
                registerSettingsRoutes(router, {
                    options,
                    logger,
                })
            },
        }),
    )

    // 外部插件：引擎只持有上下文，插件实现由组合根注入，按设置热装载与卸载。
    const externalPluginContext: EnginePluginContext = {
        dataDir: options.dataDir,
        database,
        router,
        taskCenter,
        mediaSecret,
        logger,
        emit: (event) => options.events?.(event),
        registerTaskLauncher: (type, launcher) => {
            externalTaskLaunchers.set(type, launcher)
            return () => {
                if (externalTaskLaunchers.get(type) === launcher) {
                    externalTaskLaunchers.delete(type)
                }
            }
        },
        postMessage: (input) =>
            createSystemMessage(database, {
                kind: input.kind ?? 'system',
                level: input.level ?? 'info',
                title: input.title,
                ...(input.body === undefined ? {} : { body: input.body }),
                ...(input.link === undefined ? {} : { link: input.link }),
            }),
    }
    const externalPlugins = options.externalPlugins ?? []
    /**
     * 按当前设置同步外部插件的装载状态。
     *
     * @param settings 最新设置
     * @returns 无
     */
    async function syncExternalPlugins(settings: typeof initialSettings): Promise<void> {
        for (const external of externalPlugins) {
            const shouldEnable = external.enabled(settings)
            const loaded = pluginHost.has(external.id)
            if (shouldEnable && !loaded) {
                await pluginHost.use(await external.load(externalPluginContext))
                continue
            }
            if (!shouldEnable && loaded) {
                await pluginHost.remove(external.id)
            }
        }
    }
    for (const external of externalPlugins) {
        if (!external.enabled(initialSettings)) {
            continue
        }
        await pluginHost.use(await external.load(externalPluginContext))
    }
    const builtinPluginHandles: BuiltinPluginHandle[] = externalPlugins.map((external) => {
        const manifest: PluginManifest = external.manifest ?? {
            id: external.id,
            name: external.name,
            version: external.version ?? '0.1.0',
            apiVersion: external.apiVersion ?? 1,
            description: external.description,
            engine: 'builtin',
            renderer: 'builtin',
            activation: { onStartup: true },
            permissions: { engine: [], renderer: [] },
            contributes: {},
            bundled: true,
            dependsOn: [],
            hooks: {},
        }
        return {
            manifest,
            enabled: () => external.enabled(settingsStore.snapshot()),
        }
    })
    const pluginManager = createPluginManager({
        dataDir: options.dataDir,
        host: pluginHost,
        router,
        logger,
        emit: (event) => options.events?.(event),
        registerTaskLauncher: (type, launcher) => {
            externalTaskLaunchers.set(type, launcher)
            return () => {
                if (externalTaskLaunchers.get(type) === launcher) {
                    externalTaskLaunchers.delete(type)
                }
            }
        },
        builtins: builtinPluginHandles,
        // 第三方插件默认禁用：安装入口必须由用户设置显式放行。
        canInstallExternal: () => settingsStore.snapshot().externalPluginsEnabled,
    })
    await pluginManager.start()
    /*
     * 自动续跑必须等插件装载完成：Pixiv 等外部插件在 apply 阶段才登记任务重启器，
     * 提前续跑会因「引擎不认识该任务类型」而失败，用户的同步任务就再也接不上。
     */
    resumeInterruptedTasks()
    // 能力审计：把每个外部插件实际获得的权限写进日志，便于用户核对授权范围。
    for (const plugin of pluginManager.list().filter((item) => item.source !== 'builtin')) {
        logger.info('External plugin capabilities', {
            pluginId: plugin.id,
            version: plugin.version,
            enginePermissions: plugin.permissions.engine,
            rendererPermissions: plugin.permissions.renderer,
        })
    }
    const unsubscribeExternalPlugins = settingsStore.subscribe((settings) => {
        void syncExternalPlugins(settings).catch((error: unknown) => {
            logger.error('External plugin hot-swap failed', error)
        })
    })

    return {
        dataDir: options.dataDir,
        dbPath,
        plugins: pluginHost,
        handle: (envelope, options) => {
            const started = performance.now()
            return router.handle(envelope, options).finally(() => {
                const elapsed = performance.now() - started
                // 耗时四舍五入到 0.1ms，保持“方法 路径 耗时ms”的既有格式。
                const cost = Math.round(elapsed * 10) / 10
                if (elapsed >= slowRequestThresholdMs) {
                    logger.warn(
                        `慢请求 ${envelope.method} ${envelope.path} ${cost.toFixed(1)}ms requestId=${envelope.id}`,
                        { requestId: envelope.id, elapsedMs: cost },
                    )
                    return
                }
                // 成功请求记为 DEBUG：默认不落盘也不刷控制台，排查时用 PX_LOG_LEVEL=debug 打开。
                logger.debug(`${envelope.method} ${envelope.path} ${cost.toFixed(1)}ms`, {
                    requestId: envelope.id,
                })
            })
        },
        close: () => {
            closing = true
            // 先取消延迟扫描，再停任务与关库：否则后台 sweep 会在库关闭后触发未处理拒绝。
            reader.dispose()
            unsubscribeExternalPlugins()
            for (const unsubscribe of unsubscribeLibraryEvents) {
                unsubscribe()
            }
            // 必须先停止任务再关库：取消信号会让导入/分析流水线在下一个检查点退出，
            // 避免回调在数据库关闭后继续写库导致异常或 WAL 未落盘。
            try {
                for (const status of ['pending', 'running'] as const) {
                    for (const task of taskCenter.list({ status, limit: 200 }).items) {
                        taskCenter.cancel(task.id)
                    }
                }
            } catch (error) {
                logger.warn(
                    'Failed to stop tasks before shutdown',
                    error instanceof Error ? error.message : error,
                )
            }
            // 冻结任务快照后再关库：后台流水线的收尾只会读快照，不会写已关闭的数据库。
            taskCenter.close()
            // 转码子进程必须显式终止，否则引擎退出后仍会占着 ffmpeg 与半成品文件。
            videoTranscodeQueue.dispose()
            // 计算线程池没有定时器，但工作线程会持有文件句柄并阻止进程退出，需要显式终止。
            void hashPool.close()
            void analyzePool.close()
            closeAllAlbumDatabases()
            database.close()
            logger.info('app.db closed')
            void pluginHost.dispose()
        },
    }
}

export type { EngineEvent }
