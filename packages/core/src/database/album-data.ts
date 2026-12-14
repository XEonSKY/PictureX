import type { AppDatabase } from './app-db'
import { thumbsPrepare } from './thumbs'

/**
 * 删除相册在应用库中的全部数据行（含相册本身）。
 *
 * 删除顺序有语义要求：先删 `asset_tags`，此时资产行仍然存在且未删除，
 * `asset_tags_count_delete` 触发器才会正常扣减标签计数；若先删 `assets`，
 * 触发器条件失效，全局 `tag_counts` / `tag_album_counts` 会永久偏大。
 * 逐项清理资产关联表（标签、向量、LQIP、缩略图索引）与导入、任务记录，
 * 避免留下孤儿行占位并阻塞同序号资产复用。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function deleteAlbumData(database: AppDatabase, albumId: string): void {
    database.transaction(() => {
        thumbsPrepare(database, 'DELETE FROM thumb_index WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM asset_tags WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM asset_vectors WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM assets WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM tags WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM tag_album_counts WHERE album_id = ?').run(albumId)
        database
            .prepare(
                `DELETE FROM import_items
                 WHERE task_id IN (SELECT id FROM import_tasks WHERE album_id = ?)`,
            )
            .run(albumId)
        database.prepare('DELETE FROM import_tasks WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM tasks WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM album_locks WHERE album_id = ?').run(albumId)
        database.prepare('DELETE FROM albums WHERE id = ?').run(albumId)
    })
}
