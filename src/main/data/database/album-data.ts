import type { AppDatabase } from './app-db'
import { closeAlbumStoreByPath, openAlbumStore } from '../album/album-store'
import { bumpAlbumRegistryRevision, getAlbumRecord, listAlbumRecords } from '../album/registry'
import { dirname, join } from 'node:path'
import { coreLogger } from '../util/logger'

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
    const linkDatabasePath = join(dirname(database.path), 'link.db')
    if (record) {
        const databasePath =
            record.type === 'normal' ? join(record.path, '.px', 'index.db') : linkDatabasePath
        if (record.type === 'normal') {
            closeAlbumStoreByPath(databasePath)
        } else {
            try {
                const store = openAlbumStore(database, albumId)
                store.db.transaction(() => {
                    for (const table of ['file_tags', 'file_exts', 'files', 'tags', 'album_meta']) {
                        store.db
                            .prepare(`DELETE FROM main.${table} WHERE album_id = ?`)
                            .run(albumId)
                    }
                })
            } catch (error) {
                coreLogger.warn('Failed to clean link.db rows for deleted album', {
                    albumId,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }
    deleteAlbumData(database, albumId)
    if (
        record?.type === 'link' &&
        !listAlbumRecords(database).some((item) => item.type === 'link')
    ) {
        closeAlbumStoreByPath(linkDatabasePath)
    }
}
