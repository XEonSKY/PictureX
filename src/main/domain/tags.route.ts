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
import { createOrGetTag, deleteTag, parseTagId, mergeTags, renameTag } from '../data/tags'
import { listAlbumRecords, looseAlbumPath } from '../data/album/registry'
import { openAlbumStore } from '../data/album/album-store'
import { type Router } from '../../renderer/contracts'
import type { QueryPool } from '../query/query-pool'

/**
 * 全局标签增删改查、合并与导入导出路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface TagRouteDeps {
    database: AppDatabase
    /** 同进程只读查询 worker 池 */
    queryPool: QueryPool
}

/**
 * 注册全局标签增删改查、合并与导入导出路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerTagRoutes(router: Router, deps: TagRouteDeps): void {
    const { database, queryPool } = deps

    router.on(
        listGlobalTagsRoute,
        async (ctx) => await queryPool.run('queryTags', { query: { ...ctx.query } }),
    )

    router.on(createGlobalTagRoute, (ctx) => {
        const albums = listAlbumRecords(database)
        const owner = albums.find((album) => album.path === looseAlbumPath) ?? albums[0]
        if (!owner) {
            throw new AppError('NOT_FOUND', '没有可用相册')
        }
        return createOrGetTag(database, {
            albumId: owner.album_id,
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
            const ref = parseTagId(ctx.params.tagId)
            if (ref) {
                openAlbumStore(database, ref.albumId).updateTag(ref.tagId, {
                    color: ctx.body.color,
                })
            }
            return renameTag(database, ctx.params.tagId, ctx.body.displayName) ?? tag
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
        return importTagsFromFile(database, ctx.body)
    })
}
