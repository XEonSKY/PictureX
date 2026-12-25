import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AppDatabase } from '../../database'
import { thumbsPrepare } from '../../database/thumbs'
import { forgetThumbMiss, thumbMissKey } from './negative-cache'
import { invalidateThumbPackHealth } from './integrity'
import { appendThumbs, readThumb, type ThumbEntry } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'
import { nowSeconds, toUnixSeconds } from '../../util/time'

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

/** 批量写入中的单张缩略图。 */
export interface PutThumbBatchItem {
    /** 资产序号 */
    readonly assetSeq: number
    /** 缩略图字节 */
    readonly data: Buffer
    /** 指纹，用于失效判断 */
    readonly fingerprint: string
}

/** 批量写入缩略图参数。 */
export interface PutThumbBatchOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 缓存目录 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: string
    /** 尺寸档位 */
    readonly size: ThumbSize
    /** 同一档位的缩略图列表 */
    readonly items: readonly PutThumbBatchItem[]
    /** 当前时间 */
    readonly now?: number
}

/**
 * 批量写入同一档位的缩略图并更新索引。
 *
 * 一次 pack 追加（一次 open/append）与一次事务内 upsert，避免逐张写入时每张都做
 * 一次文件追加与一次索引提交；分析任务与预热按批调用（见 analyze-task、warm）。
 * 追加失败不会写入任何索引；索引事务失败时已追加的字节成为 pack 死字节，由 GC 回收。
 *
 * @param options 批量写入参数
 * @returns 与输入同序的缩略图索引行
 */
export async function putThumbBatch(options: PutThumbBatchOptions): Promise<ThumbRow[]> {
    const { database, cacheRoot, albumId, size, items } = options
    if (items.length === 0) {
        return []
    }
    for (const item of items) {
        // 新缩略图落盘后只撤销它自己的缺失结论；其它键的记录保留，避免整屏重复探测。
        forgetThumbMiss(thumbMissKey(cacheRoot, albumId, item.assetSeq, size))
    }
    const path = thumbPackPath(cacheRoot, size)
    await mkdir(dirname(path), { recursive: true })
    const entries = await appendThumbs(
        path,
        items.map((item) => item.data),
    )
    // pack 大小已变化，健康缓存里的 revision 立刻过期（整批只需失效一次）。
    invalidateThumbPackHealth(cacheRoot, size)
    const packId = `pack-${String(size)}.pack`
    const now = toUnixSeconds(options.now ?? Date.now())
    const statement = thumbsPrepare(
        database,
        `INSERT INTO thumb_index (album_id, asset_seq, size, pack_id, offset, length, crc32,
            fingerprint, state, bytes, last_access, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)
         ON CONFLICT (album_id, asset_seq, size) DO UPDATE SET
             pack_id = excluded.pack_id, offset = excluded.offset, length = excluded.length,
             crc32 = excluded.crc32, fingerprint = excluded.fingerprint, state = 'ready',
             bytes = excluded.bytes, last_access = excluded.last_access,
             updated_at = excluded.updated_at`,
    )
    database.transaction(() => {
        for (let index = 0; index < items.length; index += 1) {
            const item = items[index] as PutThumbBatchItem
            const entry = entries[index] as ThumbEntry
            statement.run(
                albumId,
                item.assetSeq,
                size,
                packId,
                entry.offset,
                entry.length,
                entry.crc32,
                item.fingerprint,
                item.data.length,
                now,
                now,
            )
        }
    })
    return entries.map((entry) => ({ packId, entry, state: 'ready' as const }))
}

/**
 * 写入缩略图并更新索引。
 *
 * @param options 写入参数
 * @returns 缩略图索引行
 */
export async function putThumb(options: PutThumbOptions): Promise<ThumbRow> {
    const rows = await putThumbBatch({
        database: options.database,
        cacheRoot: options.cacheRoot,
        albumId: options.albumId,
        size: options.size,
        items: [
            {
                assetSeq: options.assetSeq,
                data: options.data,
                fingerprint: options.fingerprint,
            },
        ],
        now: options.now,
    })
    return rows[0] as ThumbRow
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
export async function getThumb(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): Promise<Buffer | null> {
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
        return await readThumb(thumbPackPath(cacheRoot, size), {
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
    ).run(albumId, assetSeq, size, state, nowSeconds(), error ?? null)
}

/**
 * 读取 pack 文件字节数。
 *
 * @param cacheRoot 缓存目录
 * @param size 尺寸档位
 * @returns 字节数，文件缺失返回 0
 */
export async function thumbPackSize(cacheRoot: string, size: ThumbSize): Promise<number> {
    try {
        return (await stat(thumbPackPath(cacheRoot, size))).size
    } catch {
        return 0
    }
}
