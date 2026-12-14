import {
    cleanupDuplicateGroupRoute,
    listDuplicateGroupsRoute,
    listSimilarGroupsRoute,
} from '@picturex/contracts'
import { type AppDatabase } from '@picturex/core/db'
import { cleanupDuplicateGroup, findDuplicateGroups, findSimilarGroups } from '../groups'
import { getSettingsStore } from '@picturex/core/settings'
import { type Router } from '@picturex/contracts'

/**
 * 重复与相似分组查询、清理路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface GroupRouteDeps {
    database: AppDatabase
    options: { dataDir: string }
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
    const { database, options, toGroupSummary } = deps

    router.get(listDuplicateGroupsRoute, (ctx) => {
        const result = findDuplicateGroups(database, ctx.params.albumId)
        return {
            items: result.groups.map((group) => group.map(toGroupSummary)),
            total: result.total,
            truncated: result.truncated,
        }
    })

    router.get(listSimilarGroupsRoute, async (ctx) => {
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

    router.post(cleanupDuplicateGroupRoute, (ctx) => {
        const removed = cleanupDuplicateGroup(
            database,
            ctx.params.albumId,
            ctx.body.seqs,
            ctx.body.keepSeq,
        )
        return { removed }
    })
}
