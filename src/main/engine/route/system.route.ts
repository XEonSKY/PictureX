import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
    AppError,
    getDiagnosticsRoute,
    healthRoute,
    storageInfoRoute,
    clearCacheRoute,
    systemInfoRoute,
    listLogFilesRoute,
    readLogFileRoute,
    clearLogsRoute,
    exportLogsRoute,
    createSystemMessageRoute,
    listSystemMessagesRoute,
    markMessagesReadRoute,
    deleteSystemMessageRoute,
} from '../../../renderer/contracts'
import { thumbTiers } from '../asset-rows'
import { type AppDatabase } from '../data/database'
import { thumbPackSize } from '../data/media/thumbs/cache'
import { listLogFiles, readLogFileTail } from '../system/log-files'
import { clearEngineLogs, exportEngineLogs } from '../system/log-export'
import {
    createSystemMessage,
    deleteSystemMessage,
    listSystemMessages,
    markSystemMessagesRead,
} from '../system/messages'
import { clearStorageCache, readStorageInfo } from '../system/storage'
import { type Router } from '../../../renderer/contracts'

/**
 * 系统探针、诊断、日志、消息与缓存路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface SystemRouteDeps {
    startedAt: number
    database: AppDatabase
    mediaCacheRoot: string
    dbPath: string
    options: { dataDir: string }
}

/**
 * 注册系统探针、诊断、日志、消息与缓存路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerSystemRoutes(router: Router, deps: SystemRouteDeps): void {
    const { startedAt, database, dbPath, options } = deps

    router.get(healthRoute, () => ({
        status: 'ok' as const,
        uptimeMs: Date.now() - startedAt,
    }))

    router.get(getDiagnosticsRoute, async () => {
        /**
         * 读取文件字节数。
         *
         * @param path 文件路径
         * @returns 字节数，文件缺失按 0 处理
         */
        const fileBytes = (path: string): number => {
            try {
                return statSync(path).size
            } catch {
                return 0
            }
        }
        const thumbRow = database
            .prepare(
                `SELECT COUNT(*) AS total,
                    COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed
                 FROM thumbs.thumb_index`,
            )
            .get() as { total: number; failed: number }
        const cacheRoot = join(options.dataDir, 'cache')
        let packBytes = 0
        for (const size of thumbTiers) {
            packBytes += await thumbPackSize(cacheRoot, size)
        }
        const vectorRow = database
            .prepare(
                `SELECT COUNT(*) AS total, COUNT(DISTINCT album_id) AS albums FROM asset_vectors`,
            )
            .get() as { total: number; albums: number }
        // 日志目录可能尚未创建（未写过任何日志），此时按空处理。
        const logsDir = join(options.dataDir, 'logs')
        let latestFile: string | null = null
        let latestBytes = 0
        try {
            let latestMtime = -1
            for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
                if (!entry.isFile()) {
                    continue
                }
                const stat = statSync(join(logsDir, entry.name))
                if (stat.mtimeMs > latestMtime) {
                    latestMtime = stat.mtimeMs
                    latestFile = entry.name
                    latestBytes = stat.size
                }
            }
        } catch {
            latestFile = null
            latestBytes = 0
        }
        const statusRows = database
            .prepare('SELECT status, COUNT(*) AS total FROM tasks GROUP BY status')
            .all() as { status: string; total: number }[]
        /**
         * 读取某个状态的任务数。
         *
         * @param status 任务状态
         * @returns 该状态的任务数，未出现按 0 处理
         */
        const countOf = (status: string): number =>
            statusRows.find((row) => row.status === status)?.total ?? 0
        return {
            startedAt,
            uptimeMs: Date.now() - startedAt,
            dbBytes: fileBytes(dbPath),
            thumb: {
                rows: thumbRow.total,
                failed: thumbRow.failed,
                packBytes,
            },
            vectors: {
                rows: vectorRow.total,
                albums: vectorRow.albums,
            },
            logs: {
                dir: logsDir,
                latestFile,
                latestBytes,
            },
            tasks: {
                pending: countOf('pending'),
                running: countOf('running'),
                paused: countOf('paused'),
                completed: countOf('completed'),
                partial: countOf('partial'),
                failed: countOf('failed'),
                cancelled: countOf('cancelled'),
                interrupted: countOf('interrupted'),
            },
        }
    })

    router.get(systemInfoRoute, () => ({
        // 桌面端与 Web 服务都会注入 PX_APP_VERSION；兜底只在测试或裸跑引擎时出现。
        version: process.env['PX_APP_VERSION'] ?? process.env['npm_package_version'] ?? '0.0.0',
        dataDir: options.dataDir,
        dbPath,
        platform: process.platform,
        arch: process.arch,
        node: process.versions.node,
    }))

    router.get(storageInfoRoute, () => readStorageInfo(database, options.dataDir))

    router.get(listLogFilesRoute, () => listLogFiles(join(options.dataDir, 'logs')))

    router.post(clearLogsRoute, () => clearEngineLogs(join(options.dataDir, 'logs')))

    router.post(exportLogsRoute, () => exportEngineLogs(options.dataDir))

    router.post(createSystemMessageRoute, (ctx) => createSystemMessage(database, ctx.body))

    router.get(listSystemMessagesRoute, (ctx) => listSystemMessages(database, ctx.query))

    router.post(markMessagesReadRoute, (ctx) =>
        markSystemMessagesRead(database, ctx.body.ids, ctx.body.all),
    )

    router.delete(deleteSystemMessageRoute, (ctx) => {
        if (!deleteSystemMessage(database, ctx.params.messageId)) {
            throw new AppError('NOT_FOUND', '消息不存在')
        }
        return { id: ctx.params.messageId }
    })

    router.get(readLogFileRoute, (ctx) =>
        readLogFileTail(join(options.dataDir, 'logs'), ctx.params.name, ctx.query.lines),
    )

    router.delete(clearCacheRoute, (ctx) =>
        clearStorageCache(database, options.dataDir, ctx.body.scopes),
    )
}
