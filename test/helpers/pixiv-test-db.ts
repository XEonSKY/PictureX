import { openAppDatabase, type AppDatabase } from '../../src/main/engine/data/database'
import { pixivSchema, upgradePixivSchema } from '../../src/main/engine/pixiv/schema.ts'

export type { AppDatabase }

/**
 * 打开测试数据库并建立 Pixiv 表。
 *
 * @param path 数据库文件路径
 * @returns 已建好 Pixiv 表的数据库
 */
export function openPixivDatabase(path: string): AppDatabase {
    const database = openAppDatabase(path)
    database.handle.exec(pixivSchema)
    upgradePixivSchema(database)
    return database
}
