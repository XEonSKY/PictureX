import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AppDatabase } from '../../database'
import { thumbsPrepare } from '../../database/thumbs'
import { clearThumbNegativeCache } from './negative-cache'
import { invalidateThumbPackHealth } from './integrity'
import { appendThumb, readThumb, type ThumbEntry } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'

// 档位与路径只由 paths.ts 定义，这里转出以便既有调用方继续从 cache 引用。
export { thumbPackPath }
export type { ThumbSize }

/** 缩略图缓存状态。 */
export type ThumbState = 'pending' | 'ready' | 'failed'

/** 写入缩略图参数。 */
export interface PutThumbOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 缓存目录 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly assetSeq: number
    /** 尺寸档位 */
    readonly size: ThumbSize
    /** 缩略图字节 */
    readonly data: Buffer
    /** 指纹，用于失效判断 */
    readonly fingerprint: string
    /** 当前时间 */
    readonly now?: number
}

/** 缩略图索引行。 */
export interface ThumbRow {
    readonly packId: string
    readonly entry: ThumbEntry
    readonly state: ThumbState
}

/**
 * 写入缩略图并更新索引。
 *
 * @param options 写入参数
 * @returns 缩略图索引行
 */
export function putThumb(options: PutThumbOptions): ThumbRow {
    // 新缩略图落盘后必须让此前的「确认缺失」结论失效，否则同一屏会继续 404。
    clearThumbNegativeCache()
    // pack 大小已变化，健康缓存里的 revision 立刻过期。
    invalidateThumbPackHealth(options.cacheRoot, options.size)
    const path = thumbPackPath(options.cacheRoot, options.size)
    mkdirSync(dirname(path), { recursive: true })
    const packId = `pack-${String(options.size)}.pack`
    const entry = appendThumb(path, options.data)
    const now = options.now ?? Date.now()
    thumbsPrepare(
        options.database,
        `INSERT INTO thumb_index (album_id, asset_seq, size, pack_id, offset, length, crc32,
            fingerprint, state, bytes, last_access, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)
         ON CONFLICT (album_id, asset_seq, size) DO UPDATE SET
             pack_id = excluded.pack_id, offset = excluded.offset, length = excluded.length,
             crc32 = excluded.crc32, fingerprint = excluded.fingerprint, state = 'ready',
             bytes = excluded.bytes, last_access = excluded.last_access,
             updated_at = excluded.updated_at`,
    ).run(
        options.albumId,
        options.assetSeq,
        options.size,
        packId,
        entry.offset,
        entry.length,
        entry.crc32,
        options.fingerprint,
        options.data.length,
        now,
        now,
    )
    return { packId, entry, state: 'ready' }
}

/**
 * 读取缩略图；索引缺失或校验失败时返回 null。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 缩略图字节
 */
export function getThumb(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): Buffer | null {
    const row = thumbsPrepare(
        database,
        `SELECT offset, length, crc32, state FROM thumb_index
         WHERE album_id = ? AND asset_seq = ? AND size = ?`,
    ).get(albumId, assetSeq, size) as
        { offset: number; length: number; crc32: number; state: string } | undefined
    if (!row || row.state !== 'ready') {
        return null
    }
    try {
        return readThumb(thumbPackPath(cacheRoot, size), {
            offset: row.offset,
            length: row.length,
            crc32: row.crc32,
        })
    } catch {
        return null
    }
}

/**
 * 标记缩略图缺失或失败。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @param state 目标状态
 * @param error 失败原因
 * @returns 无
 */
export function markThumbState(
    database: AppDatabase,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
    state: ThumbState,
    error?: string,
): void {
    thumbsPrepare(
        database,
        `INSERT INTO thumb_index (album_id, asset_seq, size, state, updated_at, error)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (album_id, asset_seq, size) DO UPDATE SET
             state = excluded.state, error = excluded.error, updated_at = excluded.updated_at`,
    ).run(albumId, assetSeq, size, state, Date.now(), error ?? null)
}

/**
 * 读取 pack 文件字节数。
 *
 * @param cacheRoot 缓存目录
 * @param size 尺寸档位
 * @returns 字节数，文件缺失返回 0
 */
export function thumbPackSize(cacheRoot: string, size: ThumbSize): number {
    try {
        return statSync(thumbPackPath(cacheRoot, size)).size
    } catch {
        return 0
    }
}
