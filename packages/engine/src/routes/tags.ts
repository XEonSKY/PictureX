import {
    AppError,
    createGlobalTagRoute,
    deleteGlobalTagRoute,
    listGlobalTagsRoute,
    mergeGlobalTagRoute,
    updateGlobalTagRoute,
    exportTagsRoute,
    importTagsRoute,
} from '@picturex/contracts'
import { type AppDatabase } from '@picturex/core/db'
import { importTagsFromFile, writeTagExport } from '@picturex/core/tags/export'
import {
    createOrGetTag,
    deleteTag,
    listGlobalTags,
    mergeTags,
    normalizeTagStore,
    renameTag,
} from '@picturex/core/tags'
import { queryTags } from '@picturex/core/tags/query'
import { type Router } from '@picturex/contracts'

/**
 * 全局标签增删改查、合并与导入导出路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface TagRouteDeps {
    database: AppDatabase
}

/**
 * 注册全局标签增删改查、合并与导入导出路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerTagRoutes(router: Router, deps: TagRouteDeps): void {
    const { database } = deps

    router.get(listGlobalTagsRoute, (ctx) => queryTags(database, ctx.query))

    router.post(createGlobalTagRoute, (ctx) => {
        return createOrGetTag(database, {
            name: ctx.body.name,
            displayName: ctx.body.displayName,
            color: ctx.body.color ?? null,
        })
    })

    router.patch(updateGlobalTagRoute, (ctx) => {
        const tag = renameTag(database, ctx.params.tagId, ctx.body.displayName)
        if (!tag) {
            throw new AppError('NOT_FOUND', '标签不存在')
        }
        // 颜色是可选字段：省略表示只改显示名，null 表示清除颜色。
        if (ctx.body.color !== undefined) {
            database
                .prepare('UPDATE global_tags SET color = ?, updated_at = ? WHERE id = ?')
                .run(ctx.body.color, Date.now(), ctx.params.tagId)
            return listGlobalTags(database).find((item) => item.id === ctx.params.tagId) ?? tag
        }
        return tag
    })

    router.delete(deleteGlobalTagRoute, (ctx) => {
        if (!deleteTag(database, ctx.params.tagId)) {
            throw new AppError('NOT_FOUND', '标签不存在')
        }
        return { id: ctx.params.tagId }
    })

    router.post(mergeGlobalTagRoute, (ctx) => {
        try {
            return { count: mergeTags(database, ctx.params.tagId, ctx.body.targetId) }
        } catch (error) {
            if (error instanceof RangeError) {
                throw new AppError('BAD_REQUEST', error.message)
            }
            throw error
        }
    })

    router.post(exportTagsRoute, (ctx) => writeTagExport(database, ctx.body.targetDir))

    router.post(importTagsRoute, (ctx) => {
        const result = importTagsFromFile(database, ctx.body)
        // 标签集合变化后向量检索的标签加权与相册缓存都需要刷新。
        normalizeTagStore(database)
        return result
    })
}
