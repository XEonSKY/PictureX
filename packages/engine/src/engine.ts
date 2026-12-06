import { mkdirSync, existsSync, rmSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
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
import { createSyncService } from './sync/service'
import { createPluginHost, type PluginHost } from '@picturex/runtime'
import {
    buildMediaUrl,
    buildThumbUrls,
    toAlbumStatus,
    type AlbumRow,
    type AlbumStatusValue,
    type ThumbTier,
} from './asset-rows'
import { linkFolder, linkedMediaRoot, unlinkMissingAssets } from '@picturex/core/album/linked'
import {
    ensureLooseAlbum,
    isLooseAlbum,
    populateLooseThumb,
    unbindLooseAssets,
} from '@picturex/core/album/loose'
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
import { cleanupStaleImportLocks, cleanupStaleLocks } from '@picturex/core/locks'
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
import {
    albumRootPathOf,
    containsControlCharacter,
    decodeAlbumCursor,
    decodeCursor,
    decodeLibraryCursor,
    escapeLike,
    LIBRARY_CURSOR_VERSION,
    parseTagIds,
    seedSampleData,
} from './helpers'

/** 慢请求告警阈值（毫秒）：超过该耗时的请求记一条告警日志。 */
const slowRequestThresholdMs = 500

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
    configureNetwork(initialSettings)
    configureMirror(initialSettings)
    // 宿主不承载业务：只提供上下文、配置、日志与插件注册表，具体能力由插件装载。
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
    const registeredAlbums = database
        .prepare("SELECT id, root_path, data_dir FROM albums WHERE root_path <> ''")
        .all() as { id: string; root_path: string; data_dir: string }[]
    // 进程崩溃后残留的导入锁会让后续写入永久超时，启动时先清理可判定的陈旧锁。
    // 锁现在写在相册数据目录内，因此按数据目录清理，不再触碰媒体根。
    const cleanedImportLocks = cleanupStaleImportLocks(
        registeredAlbums.map((album) =>
            album.data_dir.length > 0 ? album.data_dir : join(album.root_path, '.px'),
        ),
    )
    if (cleanedImportLocks > 0) {
        logger.warn(`已清理 ${String(cleanedImportLocks)} 个陈旧导入锁`)
    }
    for (const album of registeredAlbums) {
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
            logger.warn('相册状态刷新失败', { albumId: album.id, error })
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
            logger.warn('视频编码器检测失败，使用软件编码', error)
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
    logger.info('app.db 已打开', { dbPath })

    // 路由内抛出的非 AppError 异常由 router 统一兜底并降级为 INTERNAL，无需逐路由重复 try/catch。
    const router = createRouter({
        onUnknownError: (error, request) => {
            logger.error('未处理的请求异常', {
                method: request.method,
                path: request.path,
                error: error instanceof Error ? (error.stack ?? error.message) : String(error),
                // 只有 "fetch failed" 的日志无法定位 DNS / 代理 / 证书，这里补上真实原因。
                detail: describeFetchError(error),
            })
        },
    })
    // 多设备同步：本地变更写本机日志段，手动同步时读其他设备的段并合并进本地索引。
    const syncService = createSyncService({
        database,
        deviceId: getOrCreateMachineId(options.dataDir),
        logger,
    })
    syncService.start()
    syncService.registerRoutes(router)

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

    /**
     * 读取单个相册摘要。
     *
     * @param albumId 相册 ID
     * @returns 相册摘要
     * @throws {AppError} 相册不存在时抛出
     */
    function readAlbumSummary(albumId: string): {
        id: string
        name: string
        assetCount: number
        imageCount: number
        videoCount: number
        coverAssetId: string | null
        coverSeq: number | null
        coverUrl: string | null
        coverUrls: Partial<Record<number, string>> | null
        updatedAt: number
        status: AlbumStatusValue
        pixivMode: boolean
        kind: 'owned' | 'linked'
        rootPath: string | null
    } {
        const row = database
            .prepare(
                `SELECT a.id, a.name, a.status, a.pixiv_mode, a.kind, a.root_path,
                    COALESCE(a.last_synced_at, a.last_opened_at, 0) AS updated_at,
                    (SELECT COUNT(*) FROM assets x
                     WHERE x.album_id = a.id AND x.deleted_at IS NULL) AS asset_count,
                    (SELECT COUNT(*) FROM assets x
                     WHERE x.album_id = a.id AND x.deleted_at IS NULL
                       AND x.kind <> 'video') AS image_count,
                    (SELECT COUNT(*) FROM assets x
                     WHERE x.album_id = a.id AND x.deleted_at IS NULL
                       AND x.kind = 'video') AS video_count,
                    (SELECT x.global_id FROM assets x
                     WHERE x.album_id = a.id AND x.deleted_at IS NULL
                     AND x.seq = COALESCE(
                         (SELECT z.seq FROM assets z
                          WHERE z.album_id = a.id AND z.seq = a.cover_seq
                            AND z.deleted_at IS NULL),
                         (SELECT y.seq FROM assets y
                          WHERE y.album_id = a.id AND y.deleted_at IS NULL
                          ORDER BY y.taken_at DESC, y.seq DESC LIMIT 1))
                     LIMIT 1) AS cover_asset_id,
                    COALESCE(
                        (SELECT z.seq FROM assets z
                         WHERE z.album_id = a.id AND z.seq = a.cover_seq
                           AND z.deleted_at IS NULL),
                        (SELECT y.seq FROM assets y
                         WHERE y.album_id = a.id AND y.deleted_at IS NULL
                         ORDER BY y.taken_at DESC, y.seq DESC LIMIT 1)) AS cover_seq
                 FROM albums a WHERE a.id = ?`,
            )
            .get(albumId) as AlbumRow | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (isLooseAlbum(row.kind, row.root_path)) {
            // 全局相册即全局图库：计数与封面取全部相册的资产，打开后也是全库列表。
            const totals = database
                .prepare(
                    `SELECT COUNT(*) AS assets,
                        COALESCE(SUM(CASE WHEN kind <> 'video' THEN 1 ELSE 0 END), 0) AS images,
                        COALESCE(SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END), 0) AS videos
                     FROM assets WHERE deleted_at IS NULL`,
                )
                .get() as { assets: number; images: number; videos: number }
            const cover = database
                .prepare(
                    `SELECT album_id, seq, global_id FROM assets
                     WHERE deleted_at IS NULL
                     ORDER BY taken_at DESC, album_id ASC, seq DESC LIMIT 1`,
                )
                .get() as { album_id: string; seq: number; global_id: string } | undefined
            return {
                id: row.id,
                name: row.name,
                assetCount: totals.assets,
                imageCount: totals.images,
                videoCount: totals.videos,
                coverAssetId: cover?.global_id ?? null,
                coverSeq: cover?.seq ?? null,
                coverUrl:
                    cover === undefined
                        ? null
                        : buildMediaUrl(mediaSecret, cover.album_id, cover.seq, 'thumb'),
                coverUrls:
                    cover === undefined
                        ? null
                        : buildThumbUrls(mediaSecret, cover.album_id, cover.seq),
                updatedAt: row.updated_at,
                status: linkedStatusOf(row.id, row.kind, row.root_path, row.status),
                pixivMode: false,
                kind: 'linked',
                rootPath: row.root_path,
            }
        }
        return {
            id: row.id,
            name: row.name,
            assetCount: row.asset_count,
            imageCount: row.image_count,
            videoCount: row.video_count,
            coverAssetId: row.cover_asset_id,
            coverSeq: row.cover_seq,
            coverUrl:
                row.cover_seq === null
                    ? null
                    : buildMediaUrl(mediaSecret, row.id, row.cover_seq, 'thumb'),
            coverUrls:
                row.cover_seq === null ? null : buildThumbUrls(mediaSecret, row.id, row.cover_seq),
            updatedAt: row.updated_at,
            status: linkedStatusOf(row.id, row.kind, row.root_path, row.status),
            pixivMode: row.pixiv_mode === 1,
            kind: row.kind === 'linked' ? ('linked' as const) : ('owned' as const),
            rootPath: row.root_path,
        }
    }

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
    }): Promise<ReturnType<typeof readAlbumSummary>> {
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
            logger.info('已重新关联已有相册', { albumId: registered.id, root: target })
            return readAlbumSummary(registered.id)
        }
        const albumId = generateAlbumId()
        const now = Date.now()
        const embedded = existsSync(join(target, '.px', 'album.json'))
        const dataDir = embedded ? join(target, '.px') : join(options.dataDir, 'link', albumId)
        if (embedded) {
            openAlbumData(dataDir, target)
        } else {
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
        logger.info('已创建关联相册', { albumId, root: target, dataDir })
        return readAlbumSummary(albumId)
    }

    /** 本轮扫描中源目录树读不到内容的关联相册；只存在于内存，下次成功扫描即清除。 */
    const unreadableLinkedAlbums = new Set<string>()

    /**
     * 关联相册按源目录是否仍存在决定在线状态。
     *
     * 文件被移走或删除时相册自动转为离线（数据仍留在本地库，目录恢复后自动回到在线），
     * 挂载点还在但内容读不到的相册报错而不是离线，提示用户去检查网络盘，
     * 相册包保持引擎记录的原始状态。
     *
     * @param albumId 相册 ID
     * @param kind 相册形态
     * @param rootPath 相册根目录
     * @param stored 引擎记录的状态
     * @returns 生效状态
     */
    function linkedStatusOf(
        albumId: string,
        kind: string,
        rootPath: string,
        stored: string,
    ): AlbumStatusValue {
        if (kind !== 'linked') {
            return toAlbumStatus(stored)
        }
        // 散装媒体没有源目录：记录各自带绝对路径，不存在整册离线。
        if (isLooseAlbum(kind, rootPath)) {
            return 'online'
        }
        if (unreadableLinkedAlbums.has(albumId)) {
            return 'error'
        }
        try {
            return statSync(rootPath).isDirectory() ? 'online' : 'offline'
        } catch {
            return 'offline'
        }
    }

    /** 全局库首次读取时的失效关联清理是否已执行。 */
    let linkedSweepDone = false

    /**
     * 清理所有关联相册中已消失文件的记录。
     *
     * 只在每个引擎进程第一次读取全局图库时执行一次：用户删掉/移走文件后，
     * 全局库里那几条记录会在下一次进入图库时自动消失，无需手动刷新相册。
     *
     * @returns 无
     */
    async function sweepLinkedAlbums(): Promise<void> {
        if (linkedSweepDone) {
            return
        }
        linkedSweepDone = true
        const rows = database
            .prepare("SELECT id, root_path FROM albums WHERE kind = 'linked'")
            .all() as { id: string; root_path: string }[]
        for (const row of rows) {
            // 散装媒体逐条校验绝对路径：文件不在了、或已被别的相册收录，就解绑。
            if (isLooseAlbum('linked', row.root_path)) {
                try {
                    const removed = unbindLooseAssets(database, row.id).removed
                    if (removed > 0) {
                        logger.info('散装媒体已解绑失效记录', { albumId: row.id, removed })
                    }
                } catch (error) {
                    logger.warn('散装媒体清理失败', {
                        albumId: row.id,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
                continue
            }
            if (!existsSync(row.root_path)) {
                continue
            }
            try {
                const result = unlinkMissingAssets(database, row.id, row.root_path)
                if (result.skipped) {
                    // 读不到内容或待删比例过大：保留记录，只把相册标成异常，等用户确认。
                    unreadableLinkedAlbums.add(row.id)
                    logger.warn('关联相册本轮跳过清理', { albumId: row.id })
                    continue
                }
                unreadableLinkedAlbums.delete(row.id)
            } catch (error) {
                logger.warn('关联相册清理失败', {
                    albumId: row.id,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }

    /**
     * 计算资产对应的文件绝对路径，并做越界校验。
     *
     * 逻辑相册的存储键是文件绝对路径，没有统一的媒体根可比：
     * 这里改用文件所在目录作为「根」返回，主进程的符号链接校验仍然有效。
     *
     * @param rootPath 相册根目录
     * @param kind 相册形态
     * @param storageKey 存储键
     * @returns 校验用根目录与文件绝对路径
     * @throws {AppError} 相对路径越出媒体根时抛出
     */
    function resolveAssetFile(
        rootPath: string,
        kind: string,
        storageKey: string,
    ): { base: string; path: string } {
        if (isLooseAlbum(kind, rootPath)) {
            const filePath = resolve(storageKey)
            return { base: dirname(filePath), path: filePath }
        }
        const base = albumMediaRootPath(rootPath, kind)
        const filePath = resolve(base, storageKey)
        // 相册包内相对路径不得越出媒体根。
        if (!filePath.startsWith(`${base}${sep}`)) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        return { base, path: filePath }
    }

    function albumMediaRootPath(rootPath: string, kind: string): string {
        if (isLooseAlbum(kind, rootPath)) {
            return ''
        }
        // 相册包与关联相册的媒体都直接位于相册文件夹里。
        return linkedMediaRoot(rootPath)
    }

    /**
     * 把分组资产行转换为资产摘要。
     *
     * @param row 分组资产行
     * @returns 资产摘要
     */
    function toGroupSummary(row: {
        albumId: string
        seq: number
        globalId: string
        kind: string
        width: number
        height: number
        size: number
        takenAt: number | null
        addedAt: number
    }): {
        id: string
        albumId: string
        seq: number
        filename: string
        kind: 'image' | 'video'
        width: number
        height: number
        size: number
        takenAt: number | null
        addedAt: number | null
        favorite: boolean
        thumbUrl: string
        thumbUrls: Partial<Record<number, string>>
        originalUrl: string
        previewUrl: string | null
    } {
        return {
            id: row.globalId,
            albumId: row.albumId,
            seq: row.seq,
            filename: '',
            kind: row.kind === 'video' ? 'video' : 'image',
            width: row.width,
            height: row.height,
            size: row.size,
            takenAt: row.takenAt,
            addedAt: row.addedAt,
            favorite: false,
            thumbUrl: buildMediaUrl(mediaSecret, row.albumId, row.seq, 'thumb'),
            thumbUrls: buildThumbUrls(
                mediaSecret,
                row.albumId,
                row.seq,
                Math.max(row.width, row.height),
            ),
            originalUrl: buildMediaUrl(mediaSecret, row.albumId, row.seq, 'original'),
            // 分组行不带文件名，无法判定是否 HEIC；查看器会按序号另取资产详情。
            previewUrl: null,
        }
    }

    /** 关联相册状态扫描节流：避免每次翻页对网络盘做多次 stat。 */
    let lastLinkedSweepAt = 0
    const linkedSweepIntervalMs = 30_000

    /**
     * 节流扫描关联相册的在线状态。
     *
     * @returns 无
     */
    async function sweepLinkedAlbumsThrottled(): Promise<void> {
        const now = Date.now()
        if (now - lastLinkedSweepAt < linkedSweepIntervalMs) {
            return
        }
        lastLinkedSweepAt = now
        await sweepLinkedAlbums()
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
                `SELECT album_id,
                        COUNT(*) AS asset_count,
                        SUM(CASE WHEN kind <> 'video' THEN 1 ELSE 0 END) AS image_count,
                        SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END) AS video_count
                 FROM assets WHERE deleted_at IS NULL GROUP BY album_id`,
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
    const totalCache = new Map<string, { value: number; expiresAt: number }>()
    const totalCacheTtlMs = 3_000
    const totalCacheLimit = 64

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
        if (totalCache.size >= totalCacheLimit) {
            const oldest = totalCache.keys().next().value
            if (oldest !== undefined) {
                totalCache.delete(oldest)
            }
        }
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
                       SELECT 1 FROM thumb_cache t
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
        // 与单文件重命名保持同一套字符约束：文件名只用于展示与识别，
        // 但任何路径分隔符/控制字符都会污染后续按 filename 的解析与导出。
        if (/[\\/]/.test(template.prefix) || containsControlCharacter(template.prefix)) {
            throw new AppError('BAD_REQUEST', '文件名前缀不能包含路径分隔符或控制字符')
        }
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
        'model-download': 'message.task.type.modelDownload',
    }

    /** 任务终态对应的文案键；未知状态按原样展示。 */
    const taskStatusMessageKeys: Record<string, string> = {
        completed: 'message.task.status.completed',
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
            logger.warn('写入系统消息失败', error instanceof Error ? error.message : error)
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
            logger.warn('读取待恢复任务失败', error instanceof Error ? error.message : error)
            return
        }
        for (const task of interrupted) {
            try {
                launchExistingTask(task)
                logger.info('已自动恢复任务', { taskId: task.id, type: task.type })
            } catch (error) {
                logger.warn('自动恢复任务失败', {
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
                onDuplicate: payload?.options?.onDuplicate === 'rename' ? 'rename' : 'skip',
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

    options.events?.({ type: 'engine.ready', seq: 1, pid: process.pid })
    resumeInterruptedTasks()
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
                    readAlbumSummary,
                    readAlbumCounts,
                    linkedStatusOf,
                    createLinkedAlbum,
                    backfillLooseThumbs,
                    unreadableLinkedAlbums,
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
                    sweepLinkedAlbumsThrottled,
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
                    toGroupSummary,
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
                    albumRootPathOf,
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
    })
    await pluginManager.start()
    const unsubscribeExternalPlugins = settingsStore.subscribe((settings) => {
        void syncExternalPlugins(settings).catch((error: unknown) => {
            logger.error('外部插件热切换失败', error)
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
            syncService.stop()
            unsubscribeExternalPlugins()
            // 必须先停止任务再关库：取消信号会让导入/分析流水线在下一个检查点退出，
            // 避免回调在数据库关闭后继续写库导致异常或 WAL 未落盘。
            try {
                for (const status of ['pending', 'running'] as const) {
                    for (const task of taskCenter.list({ status, limit: 200 }).items) {
                        taskCenter.cancel(task.id)
                    }
                }
            } catch (error) {
                logger.warn('关闭前停止任务失败', error instanceof Error ? error.message : error)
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
            logger.info('app.db 已关闭')
            void pluginHost.dispose()
        },
    }
}

export type { EngineEvent }
