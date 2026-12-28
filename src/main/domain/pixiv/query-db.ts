import { join } from 'node:path'
import type { AppDatabase } from '../../data/database'
import { openSqliteDatabase } from '../../data/database/sqlite'
import { attachPixivAppViews } from './database-views'

/** 查询线程使用的 Pixiv 只读连接。 */
export interface PixivQueryConnection {
    /** 与主线程相同语义的 Pixiv 资料库连接（只读） */
    readonly database: AppDatabase
    /** 关闭连接 */
    readonly close: () => void
}

/**
 * 打开查询线程的 Pixiv 只读连接并挂载核心库视图。
 *
 * @param dataDir 引擎数据目录
 * @param appDatabasePath 核心 `app.db` 路径
 * @returns 只读连接
 */
export function openPixivQueryConnection(
    dataDir: string,
    appDatabasePath: string,
): PixivQueryConnection {
    const connection = openSqliteDatabase(join(dataDir, 'pixiv.db'), {
        readOnly: true,
        queryOnly: false,
        foreignKeys: false,
    })
    try {
        attachPixivAppViews(connection.handle, appDatabasePath)
        connection.handle.exec('PRAGMA query_only = ON')
    } catch (error) {
        connection.close()
        throw error
    }
    const database: AppDatabase = {
        handle: connection.handle,
        path: appDatabasePath,
        prepare: connection.prepare,
        transaction: connection.transaction,
        close: () => connection.close(),
    }
    return { database, close: () => connection.close() }
}
