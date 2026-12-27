import { join } from 'node:path'
import type { AppDatabase } from '../data/database'
import { openAppDatabase } from '../data/database'
import { closeAllAlbumStores } from '../data/album/album-store'
import { createEngineReader } from '../kernel-read'
import { queryLibraryAssets } from '../domain/library-query'
import { queryAlbumList, type AlbumSummarySource } from '../domain/album-list-query'
import { findDuplicateGroups, findSimilarGroups } from '../domain/groups'
import { queryTags } from '../data/tags/query'
import type { QueryTask } from './protocol'

/** 查询执行器运行依赖：主线程内联与 worker 线程共用同一份执行逻辑。 */
export interface QueryExecutorRuntime {
    /** 应用数据库（只读使用） */
    readonly database: AppDatabase
    /** 媒体签名密钥（仅用于相册摘要里生成签名封面地址） */
    readonly mediaSecret: string
    /** 相册摘要读取器 */
    readonly reader: AlbumSummarySource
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
    return {
        database,
        mediaSecret,
        reader,
        close: () => {
            closeAllAlbumStores()
            database.close()
        },
    }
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
        case 'listLibraryAssets':
            return queryLibraryAssets(runtime.database, task.payload)
        case 'listAlbums':
            return queryAlbumList(runtime.database, runtime.reader, task.payload)
        case 'queryTags':
            return await queryTags(runtime.database, task.payload.query)
        case 'duplicateGroups':
            return await findDuplicateGroups(runtime.database, task.payload.albumId)
        case 'similarGroups':
            return await findSimilarGroups(
                runtime.database,
                task.payload.albumId,
                task.payload.maxDistance,
            )
    }
}
