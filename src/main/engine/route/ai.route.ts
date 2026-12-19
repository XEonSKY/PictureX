import {
    AppError,
    benchmarkInferenceRoute,
    deleteModelRoute,
    downloadModelRoute,
    downloadWholeModelRoute,
    getAiDeviceRoute,
    listModelsRoute,
    purgeThumbnailsRoute,
    tagAssetsRoute,
    testModelSourceRoute,
    warmThumbnailsRoute,
    exportVectorCacheRoute,
    getVectorIndexStatusRoute,
    startAlbumAnalyzeRoute,
    startAlbumIndexRoute,
} from '../../../renderer/contracts'
import { type TaskSummary } from '../../../renderer/contracts'
import { type ThumbTier } from '../asset-rows'
import { type AppDatabase } from '../data/database'
import { albumDataDirOf } from '../helpers'
import {
    benchmarkInference,
    listInstalledModels,
    probeInference,
    resolveInferenceTarget,
    runtimeBackends,
} from '../ai'
import { exportVectorCache, vectorCacheStatus } from '../vector-cache'
import { indexAlbumAssets } from '../ai/indexing'
import { EMBEDDING_DIM, EMBEDDING_MODEL_ID, EMBEDDING_QUANT } from '../ai/embedding'
import { countVectorStatus } from '../vector'
import { deleteModelFiles } from '../ai/models/service'
import { purgeAlbumThumbnails, warmAlbumThumbnails } from '../data/media/thumbs/warm'
import { countPendingAnalysis } from '../data/media'
import { getSettingsStore, loadSettings } from '../data/settings'
import { moduleFetch } from '../data/net/proxy'
import { HF_OFFICIAL, currentBase, mirrorBase, probeSource } from '../data/net/mirror'
import { type TaskCenter } from '../data/jobs'
import { type Router } from '../../../renderer/contracts'

/**
 * 模型管理、索引分析、向量缓存与缩略图预热路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface AiRouteDeps {
    options: { dataDir: string }
    database: AppDatabase
    taskCenter: TaskCenter
    resolveRuntimeDeviceName: () => Promise<string | null>
    launchIndex: (taskId: string, albumId: string) => void
    launchAnalysis: (task: TaskSummary) => void
    launchModelDownload: (taskId: string, modelId: string, fileId?: string) => void
    launchWarm: (taskId: string, albumId: string, size: ThumbTier, seqs?: number[]) => void
}

/**
 * 注册模型管理、索引分析、向量缓存与缩略图预热路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerAiRoutes(router: Router, deps: AiRouteDeps): void {
    const {
        options,
        database,
        taskCenter,
        resolveRuntimeDeviceName,
        launchIndex,
        launchAnalysis,
        launchModelDownload,
        launchWarm,
    } = deps

    router.get(listModelsRoute, () => listInstalledModels(options.dataDir))

    router.post(testModelSourceRoute, async () => {
        const fetchImpl = moduleFetch('models')
        const [official, mirror] = await Promise.all([
            probeSource(fetchImpl, HF_OFFICIAL),
            probeSource(fetchImpl, mirrorBase()),
        ])
        return { official, mirror, current: currentBase() }
    })

    router.post(startAlbumIndexRoute, async (ctx) => {
        const albumId = ctx.params.albumId
        const album = database.prepare('SELECT id FROM albums WHERE id = ?').get(albumId)
        if (!album) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        // 同一相册已有排队或运行中的索引任务时直接复用，避免并行写同一批向量。
        const active = taskCenter
            .list({ albumId, limit: 50 })
            .items.find(
                (item) =>
                    item.type === 'index' &&
                    (item.status === 'pending' || item.status === 'running'),
            )
        if (active) {
            return { taskId: active.id }
        }
        // 任务负载标注运行时推理设备，界面据此显示「是否调用 GPU」；解析失败时省略该字段。
        const device = await resolveRuntimeDeviceName()
        const task = taskCenter.create({
            type: 'index',
            albumId,
            payload: { source: 'manual', ...(device ? { device } : {}) },
        })
        launchIndex(task.id, albumId)
        return { taskId: task.id }
    })

    router.post(startAlbumAnalyzeRoute, (ctx) => {
        const albumId = ctx.params.albumId
        const album = database.prepare('SELECT id FROM albums WHERE id = ?').get(albumId)
        if (!album) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const pending = countPendingAnalysis(database, albumId)
        if (pending === 0) {
            return { taskId: null, pending: 0 }
        }
        // 同一相册已有排队或运行中的分析任务时直接复用，避免两批同时写同一批缩略图。
        const active = taskCenter
            .list({ albumId, limit: 50 })
            .items.find(
                (item) =>
                    item.type === 'analyze' &&
                    (item.status === 'pending' || item.status === 'running'),
            )
        if (active) {
            return { taskId: active.id, pending }
        }
        const task = taskCenter.create({
            type: 'analyze',
            albumId,
            payload: { source: 'manual' },
        })
        launchAnalysis(task)
        return { taskId: task.id, pending }
    })

    router.post(downloadModelRoute, (ctx) => {
        const task = taskCenter.create({
            type: 'model-download',
            payload: { modelId: ctx.params.modelId, fileId: ctx.params.fileId },
        })
        launchModelDownload(task.id, ctx.params.modelId, ctx.params.fileId)
        return { taskId: task.id }
    })

    router.post(downloadWholeModelRoute, (ctx) => {
        const task = taskCenter.create({
            type: 'model-download',
            payload: { modelId: ctx.params.modelId },
        })
        launchModelDownload(task.id, ctx.params.modelId)
        return { taskId: task.id }
    })

    router.delete(deleteModelRoute, async (ctx) => {
        return deleteModelFiles(options.dataDir, ctx.params.modelId)
    })

    router.get(getAiDeviceRoute, async () => {
        const settings = loadSettings(options.dataDir)
        const probe = await probeInference()
        const target = resolveInferenceTarget(
            probe,
            settings.inferenceEngine,
            settings.inferenceDevice,
        )
        return {
            configured: settings.inferenceEngine,
            configuredDevice: settings.inferenceDevice,
            active: target.engine,
            activeDevice: target.device,
            fallback: target.fallback,
            hardware: { cpu: probe.cpu, gpus: probe.gpus },
            backends: await runtimeBackends(),
            engines: probe.engines,
        }
    })

    router.post(benchmarkInferenceRoute, async (ctx) => {
        return benchmarkInference({
            dataDir: options.dataDir,
            engine: ctx.body.engine,
            device: ctx.body.device,
            images: ctx.body.images,
        })
    })

    router.post(tagAssetsRoute, async (ctx) => {
        return indexAlbumAssets({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            seqs: ctx.body.seqs,
            limit: ctx.body.limit,
            mode: ctx.body.mode,
            vectorOnly: ctx.body.vectorOnly,
        })
    })

    router.post(exportVectorCacheRoute, async (ctx) => {
        const albumDataDir = albumDataDirOf(database, ctx.params.albumId)
        if (!albumDataDir) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (getSettingsStore(options.dataDir).get('indexing.vectorCacheExport')) {
            await exportVectorCache({
                database,
                dataDir: albumDataDir,
                albumId: ctx.params.albumId,
                modelId: EMBEDDING_MODEL_ID,
                dim: EMBEDDING_DIM,
                quant: EMBEDDING_QUANT,
            })
        }
        const status = countVectorStatus(database, ctx.params.albumId)
        return {
            modelId: EMBEDDING_MODEL_ID,
            dim: EMBEDDING_DIM,
            quant: EMBEDDING_QUANT,
            indexed: status.indexed,
            total: status.total,
            stale: status.stale,
            cache: vectorCacheStatus(albumDataDir),
        }
    })

    router.get(getVectorIndexStatusRoute, (ctx) => {
        const status = countVectorStatus(database, ctx.params.albumId)
        return {
            modelId: EMBEDDING_MODEL_ID,
            dim: EMBEDDING_DIM,
            quant: EMBEDDING_QUANT,
            indexed: status.indexed,
            total: status.total,
            stale: status.stale,
            cache: (() => {
                const albumDataDir = albumDataDirOf(database, ctx.params.albumId)
                return albumDataDir ? vectorCacheStatus(albumDataDir) : null
            })(),
        }
    })

    router.post(warmThumbnailsRoute, async (ctx) => {
        // 浏览时的小批量预热保持同步返回，整册预热转后台任务避免请求超时。
        if (ctx.body.seqs && ctx.body.seqs.length > 0) {
            // 切相册后旧相册的小批量预热不再继续：入口即放弃，省掉缩略图解码。
            if (ctx.signal.aborted) {
                throw new AppError('UNAVAILABLE', '请求已取消')
            }
            return warmAlbumThumbnails({
                database,
                dataDir: options.dataDir,
                albumId: ctx.params.albumId,
                size: ctx.body.size,
                seqs: ctx.body.seqs,
                // 透传请求取消信号：切相册后正在跑的批量预热能尽快收手（ENG-15）。
                signal: ctx.signal,
                quality: getSettingsStore(options.dataDir).get('browsing.thumbnailQuality'),
            })
        }
        const task = taskCenter.create({
            type: 'warm',
            albumId: ctx.params.albumId,
            payload: { size: ctx.body.size },
        })
        launchWarm(task.id, ctx.params.albumId, ctx.body.size)
        return { queued: 0, failed: 0, taskId: task.id }
    })

    router.delete(purgeThumbnailsRoute, async (ctx) => {
        return purgeAlbumThumbnails(database, options.dataDir, ctx.params.albumId)
    })
}
