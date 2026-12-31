import { join } from 'node:path'
import type { AppDatabase } from '../data/database'
import { openAppDatabase } from '../data/database'
import { closeAllAlbumStores } from '../data/album/album-store'
import { createEngineReader } from '../kernel-read'
import { queryAlbumAssets, queryLibraryAssets } from '../domain/library-query'
import { queryAlbumList, type AlbumSummarySource } from '../domain/album-list-query'
import { findDuplicateGroups, findSimilarGroups } from '../domain/groups'
import { queryTags } from '../data/tags/query'
import { bindLocalMatchCore, syncLocalMatchVersion } from '../domain/pixiv/local-match'
import { openPixivQueryConnection, type PixivQueryConnection } from '../domain/pixiv/query-db'
import {
    listPixivWorks,
    queryPixivAuthorsRaw,
    queryPixivTagsRaw,
    readPixivOverview,
} from '../domain/pixiv/works'
import type { QueryTask } from './protocol'

/** 查询执行器运行依赖：主线程内联与 worker 线程共用同一份执行逻辑。 */
export interface QueryExecutorRuntime {
    /** 引擎数据目录 */
    readonly dataDir: string
    /** 应用数据库（只读使用） */
    readonly database: AppDatabase
    /** 媒体签名密钥（仅用于相册摘要里生成签名封面地址） */
    readonly mediaSecret: string
    /** 相册摘要读取器 */
    readonly reader: AlbumSummarySource
    /** 懒加载的 Pixiv 只读连接；由第一次 Pixiv 查询创建 */
    pixiv?: PixivQueryConnection
}

/**
 * 在查询 worker 内创建独立运行环境：打开只读 app.db 并构造摘要读取器。
 *
 * @param dataDir 引擎数据目录
 * @param mediaSecret 媒体签名密钥
 * @returns 运行环境与释放函数
 */
export function createQueryRuntime(
    dataDir: string,
    mediaSecret: string,
): QueryExecutorRuntime & { readonly close: () => void } {
    const database = openAppDatabase(join(dataDir, 'app.db'), { readOnly: true })
    const reader = createEngineReader({
        database,
        mediaSecret,
        logger: {
            info: () => undefined,
            warn: () => undefined,
        },
    })
    const runtime: QueryExecutorRuntime & { readonly close: () => void } = {
        dataDir,
        database,
        mediaSecret,
        reader,
        close: () => {
            runtime.pixiv?.close()
            runtime.pixiv = undefined
            closeAllAlbumStores()
            database.close()
        },
    }
    return runtime
}

/**
 * 读取（必要时打开）Pixiv 只读连接。
 *
 * @param runtime 运行环境
 * @returns Pixiv 资料库连接
 */
function pixivDatabaseOf(runtime: QueryExecutorRuntime): AppDatabase {
    if (runtime.pixiv === undefined) {
        const connection = openPixivQueryConnection(runtime.dataDir, runtime.database.path)
        bindLocalMatchCore(connection.database, runtime.database)
        runtime.pixiv = connection
    }
    return runtime.pixiv.database
}

/**
 * 执行一条只读查询任务。
 *
 * 该函数不触碰 Electron API；在主线程内联调用或查询 worker 中调用都走同一套实现，
 * 保证两条路径结果完全一致。
 *
 * @param runtime 运行环境
 * @param task 查询任务
 * @returns 查询结果（可结构化克隆）
 */
export async function executeQueryTask(
    runtime: QueryExecutorRuntime,
    task: QueryTask,
): Promise<unknown> {
    switch (task.kind) {
        case 'listAssets':
            return queryAlbumAssets(runtime.database, task.payload)
        case 'listLibraryAssets':
            return queryLibraryAssets(runtime.database, task.payload)
        case 'listAlbums':
            return queryAlbumList(runtime.database, runtime.reader, task.payload)
        case 'queryTags':
            return await queryTags(runtime.database, task.payload.query, {
                revision: task.payload.revision,
            })
        case 'duplicateGroups':
            return await findDuplicateGroups(runtime.database, task.payload.albumId)
        case 'similarGroups':
            return await findSimilarGroups(
                runtime.database,
                task.payload.albumId,
                task.payload.maxDistance,
            )
        case 'listPixivWorks': {
            syncLocalMatchVersion(task.payload.version)
            return listPixivWorks(pixivDatabaseOf(runtime), task.payload.query, {
                allowR18: task.payload.allowR18,
            })
        }
        case 'listPixivTags':
            syncLocalMatchVersion(task.payload.version)
            return queryPixivTagsRaw(
                pixivDatabaseOf(runtime),
                task.payload.query,
                task.payload.query.limit,
            )
        case 'listPixivAuthors':
            syncLocalMatchVersion(task.payload.version)
            return queryPixivAuthorsRaw(
                pixivDatabaseOf(runtime),
                task.payload.query,
                task.payload.query.limit,
            )
        case 'readPixivOverview':
            syncLocalMatchVersion(task.payload.version)
            return readPixivOverview(pixivDatabaseOf(runtime))
    }
}
