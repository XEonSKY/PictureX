import {
    AppError,
    createGlobalTagRoute,
    deleteGlobalTagRoute,
    listGlobalTagsRoute,
    mergeGlobalTagRoute,
    updateGlobalTagRoute,
    exportTagsRoute,
    importTagsRoute,
} from '../../renderer/contracts'
import { type AppDatabase } from '../data/database'
import { importTagsFromFile, writeTagExport } from '../data/tags/export'
import {
    createOrGetTag,
    deleteTag,
    getGlobalTag,
    mergeTags,
    normalizeTagStore,
    renameTag,
} from '../data/tags'
import { queryTags } from '../data/tags/query'
import { type Router } from '../../renderer/contracts'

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

    router.on(listGlobalTagsRoute, (ctx) => queryTags(database, ctx.query))

    router.on(createGlobalTagRoute, (ctx) => {
        return createOrGetTag(database, {
            name: ctx.body.name,
            displayName: ctx.body.displayName,
            color: ctx.body.color ?? null,
        })
    })

    router.on(updateGlobalTagRoute, (ctx) => {
        const tag = renameTag(database, ctx.params.tagId, ctx.body.displayName)
        if (!tag) {
            throw new AppError('NOT_FOUND', '标签不存在')
        }
        // 颜色是可选字段：省略表示只改显示名，null 表示清除颜色。
        if (ctx.body.color !== undefined) {
            database
                .prepare('UPDATE global_tags SET color = ?, updated_at = ? WHERE id = ?')
                .run(ctx.body.color, Math.floor(Date.now() / 1000), ctx.params.tagId)
            // 按 ID 直接取回单条标签，不再为返回一个标签加载全部全局标签。
            return getGlobalTag(database, ctx.params.tagId) ?? tag
        }
        return tag
    })

    router.on(deleteGlobalTagRoute, (ctx) => {
        if (!deleteTag(database, ctx.params.tagId)) {
            throw new AppError('NOT_FOUND', '标签不存在')
        }
        return { id: ctx.params.tagId }
    })

    router.on(mergeGlobalTagRoute, (ctx) => {
        try {
            return { count: mergeTags(database, ctx.params.tagId, ctx.body.targetId) }
        } catch (error) {
            if (error instanceof RangeError) {
                throw new AppError('BAD_REQUEST', error.message)
            }
            throw error
        }
    })

    router.on(exportTagsRoute, (ctx) => writeTagExport(database, ctx.body.targetDir))

    router.on(importTagsRoute, (ctx) => {
        const result = importTagsFromFile(database, ctx.body)
        // 标签集合变化后刷新归一化标签与相册缓存。
        normalizeTagStore(database)
        return result
    })
}
