import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import {
    AppError,
    listDirectoryRoute,
    previewImportRoute,
    startImportRoute,
    statPathRoute,
} from '../../renderer/contracts'
import { type AppDatabase } from '../data/database'
import { detectMedia, previewImport } from '../data/import'
import { listDirectory, statPath } from '../data/fs'
import { type TaskCenter } from '../data/jobs'
import { type Router } from '../../renderer/contracts'
import { getAlbumRecord } from '../data/album/registry'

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
        albumId: number,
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
 * @param signal 取消信号
 * @returns 无
 * @throws {AppError} 源不存在或单文件不是媒体时抛出 BAD_REQUEST
 */
async function assertImportSources(
    sourceRoot: string,
    sources: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    for (const source of [sourceRoot, ...sources]) {
        if (signal?.aborted === true) {
            throw new AppError('UNAVAILABLE', '请求已取消')
        }
        let stats: Awaited<ReturnType<typeof stat>>
        try {
            stats = await stat(source)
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

    router.on(listDirectoryRoute, async (ctx) => ({
        items: await listDirectory(ctx.body.path),
    }))

    router.on(statPathRoute, async (ctx) => statPath(ctx.body.path))

    router.on(previewImportRoute, async (ctx) => {
        const album = getAlbumRecord(database, ctx.body.albumId)
        if (!album) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (album.type === 'link') {
            throw new AppError('CONFLICT', '关联文件夹不支持导入，文件不会被写入源目录')
        }
        await assertImportSources(ctx.body.sourceRoot, ctx.body.sources ?? [], ctx.signal)
        return previewImport(
            database,
            ctx.body.albumId,
            ctx.body.sourceRoot,
            ctx.body.sources ?? [],
            { signal: ctx.signal },
        )
    })

    router.on(startImportRoute, async (ctx) => {
        const row = getAlbumRecord(database, ctx.body.albumId)
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (row.type === 'link') {
            throw new AppError('CONFLICT', '关联文件夹不支持导入，文件不会被写入源目录')
        }
        if (!row.path) {
            throw new AppError('CONFLICT', '相册尚未绑定本地目录')
        }
        await assertImportSources(ctx.body.sourceRoot, ctx.body.sources ?? [], ctx.signal)
        const importOptions = ctx.body.options ?? { onDuplicate: 'auto' as const }
        // 同一相册同一时刻只推进一个导入；重复拖放/按钮并发在主进程侧合并，
        // 避免渲染层任务事件尚未到达时产生第二个任务并撞写锁。
        const active = taskCenter.findActive('import', ctx.body.albumId)
        if (active) {
            return { taskId: active.id }
        }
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
