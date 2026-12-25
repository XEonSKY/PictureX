import {
    AppError,
    cleanupDuplicateGroupRoute,
    listDuplicateGroupsRoute,
    listSimilarGroupsRoute,
} from '../../renderer/contracts'
import { type AppDatabase } from '../data/database'
import { deleteAssets } from '../data/media/trash'
import { findDuplicateGroups, findSimilarGroups } from './groups'
import { getSettingsStore } from '../data/settings'
import { type Router } from '../../renderer/contracts'

/**
 * 重复与相似分组查询、清理路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface GroupRouteDeps {
    database: AppDatabase
    options: { dataDir: string }
    /** 删除事件广播：重复组清理走完整删除路径后需通知渲染层与索引。 */
    libraryEvents: {
        assetDeleted: (albumId: string, seq: number) => void
    }
    toGroupSummary: (row: {
        albumId: string
        seq: number
        globalId: string
        kind: string
        width: number
        height: number
        size: number
        takenAt: number | null
        addedAt: number
    }) => {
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
    }
}

/**
 * 注册重复与相似分组查询、清理路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerGroupRoutes(router: Router, deps: GroupRouteDeps): void {
    const { database, options, toGroupSummary, libraryEvents } = deps

    router.on(listDuplicateGroupsRoute, (ctx) => {
        const result = findDuplicateGroups(database, ctx.params.albumId)
        return {
            items: result.groups.map((group) => group.map(toGroupSummary)),
            total: result.total,
            truncated: result.truncated,
        }
    })

    router.on(listSimilarGroupsRoute, async (ctx) => {
        // 阈值来自设置百分比，换算成 64 位汉明距离；查询参数仅用于内部调试。
        const similarThreshold = getSettingsStore(options.dataDir).get('browsing.similarThreshold')
        const maxDistance =
            ctx.query.maxDistance ?? Math.round(((100 - similarThreshold) / 100) * 64)
        const result = await findSimilarGroups(database, ctx.params.albumId, maxDistance)
        return {
            items: result.groups.map((group) => group.map(toGroupSummary)),
            total: result.total,
            truncated: result.truncated,
        }
    })

    router.on(cleanupDuplicateGroupRoute, async (ctx) => {
        // 重复组清理必须走完整删除路径（回收站移动 + 相册写锁 + index.db 同步 + 事件广播），
        // 不能再裸 UPDATE deleted_at，否则关联相册复活、渲染层收不到删除、被清理项不可恢复（ENG-02）。
        const { seqs, keepSeq } = ctx.body
        if (!seqs.includes(keepSeq)) {
            throw new AppError('BAD_REQUEST', '保留资产必须属于待清理分组')
        }
        const targets = [...new Set(seqs)].filter((seq) => seq !== keepSeq)
        if (targets.length === 0) {
            return { removed: 0 }
        }
        const deleted = await deleteAssets({
            database,
            albumId: ctx.params.albumId,
            seqs: targets,
        })
        for (const seq of deleted.seqs) {
            libraryEvents.assetDeleted(ctx.params.albumId, seq)
        }
        return { removed: deleted.deleted }
    })
}
