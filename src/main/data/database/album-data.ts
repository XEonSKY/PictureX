import type { AppDatabase } from './app-db'
import { closeAlbumStoreByPath } from '../album/album-store'
import { bumpAlbumRegistryRevision, getAlbumRecord } from '../album/registry'
import { join } from 'node:path'

/**
 * 删除相册在 `app.db` 中的关联行（导入明细、导入任务、任务、锁、登记）。
 *
 * 资产/标签数据位于相册库：普通相册删除 `.px` 目录，link 数据随登记删除后由
 * 调用方另行清理 `link.db` 行。本函数只处理应用运行库。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function deleteAlbumData(database: AppDatabase, albumId: number): void {
    database.transaction(() => {
        database
            .prepare(
                `DELETE FROM import_items
                 WHERE task_id IN (SELECT task_id FROM import_tasks WHERE album_id = ?)`,
            )
            .run(albumId)
        database.prepare('DELETE FROM import_tasks WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM tasks WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM album_locks WHERE album_id = ?').run(albumId)
        const deleted = database.prepare('DELETE FROM albums WHERE album_id = ?').run(albumId)
        if (Number(deleted.changes) > 0) {
            bumpAlbumRegistryRevision()
        }
    })
}

/**
 * 删除相册在 `app.db` 中的关联行并释放已缓存的相册库连接。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export async function deleteAlbumDataAsync(database: AppDatabase, albumId: number): Promise<void> {
    const record = getAlbumRecord(database, albumId)
    if (record) {
        const databasePath =
            record.type === 'normal'
                ? join(record.path, '.px', 'index.db')
                : join(database.path, '..', 'link.db')
        closeAlbumStoreByPath(databasePath)
    }
    deleteAlbumData(database, albumId)
}
