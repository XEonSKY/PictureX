import { unlink } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { AppError } from '@picturex/contracts'
import type { AppDatabase } from '../database'
import { compactThumbPacks } from './thumbs/gc'
import { syncAlbumAsset } from '../album/album-db'

/** 回收站清理参数。 */
export interface PurgeAlbumTrashOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 仅清理这些序号；未传时清理该相册全部已删除资产 */
    readonly seqs?: readonly number[]
    /** 数据目录，用于回收缩略图 pack 中的死字节；省略时跳过回收 */
    readonly dataDir?: string
}

/** 回收站清理结果。 */
export interface PurgeAlbumTrashResult {
    /** 实际删除的资产行数 */
    readonly removed: number
    /** 重写缩略图 pack 后回收的字节数 */
    readonly reclaimedBytes: number
}

/** 待清理的资产行。 */
interface TrashAssetRow {
    /** 资产序号 */
    readonly seq: number
    /** 相对媒体根的存储键 */
    readonly storage_key: string
}

/**
 * 读取相册媒体根目录的绝对路径。
 *
 * 媒体文件就放在相册文件夹（或关联源目录）里，媒体根即相册根。
 *
 * @param root 相册根目录绝对路径
 * @returns 媒体根绝对路径
 */
function resolveMediaRoot(root: string): string {
    return resolve(root)
}

/**
 * 物理清理相册回收站：删除已标记删除的媒体文件及其数据库记录。
 *
 * 文件路径必须位于媒体根目录内，越界存储键只清理数据库行、不删除文件；
 * 文件缺失或删除失败均不中断，返回数据库实际删除的资产行数。
 *
 * @param options 清理参数
 * @returns 清理结果
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export async function purgeAlbumTrash(
    options: PurgeAlbumTrashOptions,
): Promise<PurgeAlbumTrashResult> {
    const album = options.database
        .prepare('SELECT root_path FROM albums WHERE id = ?')
        .get(options.albumId) as { root_path: string } | undefined
    if (!album) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }

    const seqs = options.seqs
    if (seqs !== undefined && seqs.length === 0) {
        return { removed: 0, reclaimedBytes: 0 }
    }

    const mediaRoot = resolveMediaRoot(resolve(album.root_path))
    const condition = seqs === undefined ? '' : ` AND seq IN (${seqs.map(() => '?').join(', ')})`
    const rows = options.database
        .prepare(
            `SELECT seq, storage_key FROM assets
             WHERE album_id = ? AND deleted_at IS NOT NULL${condition}
             ORDER BY seq ASC`,
        )
        .all(options.albumId, ...(seqs ?? [])) as unknown as TrashAssetRow[]

    const removed = options.database.transaction(() => {
        const deleteAsset = options.database.prepare(
            'DELETE FROM assets WHERE album_id = ? AND seq = ?',
        )
        const deleteTags = options.database.prepare(
            'DELETE FROM asset_tags WHERE album_id = ? AND asset_seq = ?',
        )
        const deleteThumbs = options.database.prepare(
            'DELETE FROM thumb_cache WHERE album_id = ? AND asset_seq = ?',
        )
        const deleteLqip = options.database.prepare(
            'DELETE FROM asset_lqip WHERE album_id = ? AND asset_seq = ?',
        )
        let count = 0
        for (const row of rows) {
            const result = deleteAsset.run(options.albumId, row.seq) as {
                changes: number | bigint
            }
            count += Number(result.changes)
            deleteTags.run(options.albumId, row.seq)
            deleteThumbs.run(options.albumId, row.seq)
            deleteLqip.run(options.albumId, row.seq)
        }
        return count
    })

    for (const row of rows) {
        syncAlbumAsset(options.database, options.albumId, row.seq)
    }

    // 先提交数据库再删除文件：删除失败只会留下孤儿文件，
    // 不会出现"文件已消失但记录仍在"的坏状态。
    for (const row of rows) {
        const path = resolve(mediaRoot, row.storage_key)
        if (!path.startsWith(`${mediaRoot}${sep}`)) {
            continue
        }
        try {
            await unlink(path)
        } catch {
            // 文件已缺失或无法删除时忽略，孤儿文件可由缓存清理回收
        }
    }

    const reclaimedBytes =
        options.dataDir === undefined
            ? 0
            : compactThumbPacks(options.database, options.dataDir).bytes
    return { removed, reclaimedBytes }
}
