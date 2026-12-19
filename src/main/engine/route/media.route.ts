import {
    AppError,
    purgeThumbnailsRoute,
    startAlbumAnalyzeRoute,
    warmThumbnailsRoute,
    type Router,
    type TaskSummary,
} from '../../../renderer/contracts'
import type { ThumbTier } from '../asset-rows'
import type { AppDatabase } from '../data/database'
import { countPendingAnalysis } from '../data/media'
import { purgeAlbumThumbnails, warmAlbumThumbnails } from '../data/media/thumbs/warm'
import { type TaskCenter } from '../data/jobs'
import { getSettingsStore } from '../data/settings'

/**
 * 媒体分析、缩略图预热与清理路由。
 *
 * AI/推理路由已随 AI 功能下线移除；这些非 AI 媒体任务路由独立保留。
 */
export interface MediaRouteDeps {
    options: { dataDir: string }
    database: AppDatabase
    taskCenter: TaskCenter
    launchAnalysis: (task: TaskSummary) => void
    launchWarm: (taskId: string, albumId: string, size: ThumbTier, seqs?: number[]) => void
}

/**
 * 注册媒体分析、缩略图预热与清理路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerMediaRoutes(router: Router, deps: MediaRouteDeps): void {
    const { options, database, taskCenter, launchAnalysis, launchWarm } = deps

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
