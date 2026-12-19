import { statSync } from 'node:fs'
import { basename, extname } from 'node:path'
import {
    AppError,
    listDirectoryRoute,
    previewImportRoute,
    startImportRoute,
    statPathRoute,
} from '../../../renderer/contracts'
import { type AppDatabase } from '../data/database'
import { detectMedia, previewImport } from '../data/import'
import { listDirectory, statPath } from '../fs'
import { type TaskCenter } from '../data/jobs'
import { type Router } from '../../../renderer/contracts'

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
        importOptions?: {
            onDuplicate?: 'auto' | 'overwrite' | 'skip' | 'coexist'
            autoTagIds?: readonly string[]
        },
    ) => void
}

/**
 * 校验导入源：路径必须存在，单文件必须是受支持的媒体格式。
 *
 * 目录内容由扫描器处理；这里只把「路径写错」与「选中非媒体文件」提前变成明确错误。
 *
 * @param sourceRoot 主源
 * @param sources 额外源
 * @returns 无
 * @throws {AppError} 源不存在或单文件不是媒体时抛出 BAD_REQUEST
 */
function assertImportSources(sourceRoot: string, sources: readonly string[]): void {
    for (const source of [sourceRoot, ...sources]) {
        let stats: ReturnType<typeof statSync>
        try {
            stats = statSync(source)
        } catch {
            throw new AppError('BAD_REQUEST', `导入源不存在：${source}`)
        }
        if (stats.isFile() && detectMedia(extname(source)) === null) {
            throw new AppError('BAD_REQUEST', `不是受支持的媒体文件：${basename(source)}`)
        }
        if (!stats.isFile() && !stats.isDirectory()) {
            throw new AppError('BAD_REQUEST', `导入源不是文件或目录：${source}`)
        }
    }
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
        assertImportSources(ctx.body.sourceRoot, ctx.body.sources ?? [])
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
        assertImportSources(ctx.body.sourceRoot, ctx.body.sources ?? [])
        const importOptions = ctx.body.options ?? { onDuplicate: 'auto' as const }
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
