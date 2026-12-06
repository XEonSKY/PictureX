import {
    AppError,
    listDirectoryRoute,
    previewImportRoute,
    startImportRoute,
    statPathRoute,
} from '@picturex/contracts'
import { type AppDatabase } from '@picturex/core/db'
import { previewImport } from '@picturex/core/import'
import { listDirectory, statPath } from '../fs'
import { type TaskCenter } from '@picturex/core/jobs'
import { type Router } from '@picturex/contracts'

/**
 * 目录浏览、导入预览与导入任务路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface ImportRouteDeps {
    database: AppDatabase
    taskCenter: TaskCenter
    launchImport: (
        taskId: string,
        albumId: string,
        sourceRoot: string,
        sources?: readonly string[],
        importOptions?: { onDuplicate?: 'skip' | 'rename'; autoTagIds?: readonly string[] },
    ) => void
}

/**
 * 注册目录浏览、导入预览与导入任务路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerImportRoutes(router: Router, deps: ImportRouteDeps): void {
    const { database, taskCenter, launchImport } = deps

    router.post(listDirectoryRoute, async (ctx) => ({
        items: await listDirectory(ctx.body.path),
    }))

    router.post(statPathRoute, async (ctx) => statPath(ctx.body.path))

    router.post(previewImportRoute, async (ctx) => {
        const album = database
            .prepare('SELECT id, kind FROM albums WHERE id = ?')
            .get(ctx.body.albumId) as { id: string; kind: string } | undefined
        if (!album) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (album.kind === 'linked') {
            throw new AppError('CONFLICT', '关联文件夹不支持导入，文件不会被写入源目录')
        }
        return previewImport(
            database,
            ctx.body.albumId,
            ctx.body.sourceRoot,
            ctx.body.sources ?? [],
            { signal: ctx.signal },
        )
    })

    router.post(startImportRoute, (ctx) => {
        const row = database
            .prepare('SELECT root_path, kind FROM albums WHERE id = ?')
            .get(ctx.body.albumId) as { root_path: string; kind: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (row.kind === 'linked') {
            throw new AppError('CONFLICT', '关联文件夹不支持导入，文件不会被写入源目录')
        }
        if (!row.root_path) {
            throw new AppError('CONFLICT', '相册尚未绑定本地目录')
        }
        const importOptions = ctx.body.options ?? { onDuplicate: 'skip' as const }
        const task = taskCenter.create({
            type: 'import',
            albumId: ctx.body.albumId,
            payload: {
                sourceRoot: ctx.body.sourceRoot,
                sources: ctx.body.sources ?? [],
                options: importOptions,
            },
        })
        launchImport(
            task.id,
            ctx.body.albumId,
            ctx.body.sourceRoot,
            ctx.body.sources ?? [],
            importOptions,
        )
        return { taskId: task.id }
    })
}
