import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { openThumbsCacheDatabase } from '../../database/thumbs'
import { forgetThumbMiss, thumbMissKey } from './negative-cache'
import { noteThumbPackHealthy, prepareThumbPackForAppend } from './integrity'
import { invalidateLocalFileInspectionCache } from '../local-file'
import { appendThumbs, readThumb, type ThumbEntry } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'
import { toUnixSeconds } from '../../util/time'
import { invalidateThumbIndexForAsset, setThumbIndexEntry } from './thumb-index'
import { invalidateThumbBytes } from './byte-lru'
import { getActiveDeviceProfile } from '../../io/device-profile'

export { thumbPackPath }
export type { ThumbSize }

/** 缩略图缓存状态（`pending` 不持久化，等价于无行）。 */
type ThumbState = 'pending' | 'ready' | 'failed'

/** 写入缩略图参数。 */
export interface PutThumbOptions {
    /** 缓存根 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: number
    /** 资产序号 */
    readonly assetSeq: number
    /** 尺寸档位 */
    readonly size: ThumbSize
    /** 缩略图字节 */
    readonly data: Buffer
    /** 指纹，用于失效判断 */
    readonly fingerprint: string
    /** 当前时间（毫秒） */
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
    /** 缓存根 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: number
    /** 尺寸档位 */
    readonly size: ThumbSize
    /** 同一档位的缩略图列表 */
    readonly items: readonly PutThumbBatchItem[]
    /** 当前时间（毫秒） */
    readonly now?: number
}

/**
 * 批量写入同一档位的缩略图并更新索引。
 *
 * @param options 批量写入参数
 * @returns 与输入同序的缩略图索引行
 */
export async function putThumbBatch(options: PutThumbBatchOptions): Promise<ThumbRow[]> {
    const { cacheRoot, albumId, size, items } = options
    if (items.length === 0) {
        return []
    }
    for (const item of items) {
        forgetThumbMiss(thumbMissKey(cacheRoot, albumId, item.assetSeq, size))
    }
    const part = 0
    const path = thumbPackPath(cacheRoot, size, part)
    await mkdir(dirname(path), { recursive: true })
    // 先打开索引库：首次打开可能因格式版本/旧表迁移清理 pack，必须在追加之前完成。
    const db = openThumbsCacheDatabase(cacheRoot)
    // 损坏/空文件先清掉再追加，避免把新条目接在坏魔数后面。
    prepareThumbPackForAppend(cacheRoot, size)
    const entries = await appendThumbs(
        path,
        items.map((item) => item.data),
    )
    invalidateLocalFileInspectionCache(path)
    // 刚追加的字节一定有效：直接刷新健康缓存，下一次读取无需再扫整包。
    noteThumbPackHealthy(cacheRoot, size)
    const table = 'thumbs'
    const now = toUnixSeconds(options.now ?? Date.now())
    const statement = db.prepare(
        `INSERT INTO ${table} (album_id, asset_seq, size, part, offset, length, crc32, fingerprint,
            state, last_access, updated_at, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, NULL)
         ON CONFLICT (album_id, asset_seq, size) DO UPDATE SET
             part = excluded.part, offset = excluded.offset, length = excluded.length,
             crc32 = excluded.crc32, fingerprint = excluded.fingerprint, state = 'ready',
             last_access = excluded.last_access, updated_at = excluded.updated_at, error = NULL`,
    )
    // 按介质配置分块提交：HDD/USB 用更小事务降低锁与日志抖动，SSD 用大事务摊薄提交成本。
    const batchRows = Math.max(1, getActiveDeviceProfile().writeBatchRows)
    for (let start = 0; start < items.length; start += batchRows) {
        db.transaction(() => {
            for (let index = start; index < Math.min(items.length, start + batchRows); index += 1) {
                const item = items[index] as PutThumbBatchItem
                const entry = entries[index] as ThumbEntry
                statement.run(
                    albumId,
                    item.assetSeq,
                    size,
                    part,
                    entry.offset,
                    entry.length,
                    entry.crc32,
                    item.fingerprint,
                    now,
                    now,
                )
            }
        })
    }
    for (let index = 0; index < items.length; index += 1) {
        const item = items[index] as PutThumbBatchItem
        invalidateThumbBytes(cacheRoot, albumId, item.assetSeq, size)
        const entry = entries[index] as ThumbEntry
        setThumbIndexEntry(cacheRoot, {
            albumId,
            assetSeq: item.assetSeq,
            size,
            part,
            offset: entry.offset,
            length: entry.length,
            crc32: entry.crc32,
        })
    }
    return entries.map((entry) => ({
        packId: `${String(size)}px.${String(part)}.pack`,
        entry,
        state: 'ready' as const,
    }))
}

/**
 * 写入缩略图并更新索引。
 *
 * @param options 写入参数
 * @returns 缩略图索引行
 */
export async function putThumb(options: PutThumbOptions): Promise<ThumbRow> {
    const rows = await putThumbBatch({
        cacheRoot: options.cacheRoot,
        albumId: options.albumId,
        size: options.size,
        items: [
            { assetSeq: options.assetSeq, data: options.data, fingerprint: options.fingerprint },
        ],
        now: options.now,
    })
    return rows[0] as ThumbRow
}

/**
 * 读取缩略图；索引缺失或校验失败时返回 null。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 缩略图字节
 */
/** 公开接口。 @public */
export async function getThumb(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): Promise<Buffer | null> {
    const db = openThumbsCacheDatabase(cacheRoot)
    const table = 'thumbs'
    const row = db
        .prepare(
            `SELECT part, offset, length, crc32, state FROM ${table}
             WHERE album_id = ? AND asset_seq = ? AND size = ?`,
        )
        .get(albumId, assetSeq, size) as
        | {
              part: number
              offset: number | null
              length: number | null
              crc32: number | null
              state: string
          }
        | undefined
    if (
        !row ||
        row.state !== 'ready' ||
        row.offset === null ||
        row.length === null ||
        row.crc32 === null
    ) {
        return null
    }
    try {
        return await readThumb(thumbPackPath(cacheRoot, size, row.part), {
            offset: row.offset,
            length: row.length,
            crc32: row.crc32,
        })
    } catch {
        return null
    }
}

/**
 * 删除某资产在全部尺寸档位的缩略图索引。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @returns 无
 */
export function clearThumbsForAsset(cacheRoot: string, albumId: number, assetSeq: number): void {
    clearThumbsForAssets(cacheRoot, albumId, [assetSeq])
}

/**
 * 批量删除若干资产在全部尺寸档位的缩略图索引，并失效内存索引。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeqs 资产序号列表
 * @returns 无
 */
export function clearThumbsForAssets(
    cacheRoot: string,
    albumId: number,
    assetSeqs: readonly number[],
): void {
    if (assetSeqs.length === 0) {
        return
    }
    const db = openThumbsCacheDatabase(cacheRoot)
    const statement = db.prepare('DELETE FROM thumbs WHERE album_id = ? AND asset_seq = ?')
    db.transaction(() => {
        for (const assetSeq of assetSeqs) {
            statement.run(albumId, assetSeq)
        }
    })
    for (const assetSeq of assetSeqs) {
        invalidateThumbIndexForAsset(cacheRoot, albumId, assetSeq)
        invalidateThumbBytes(cacheRoot, albumId, assetSeq)
    }
}

/**
 * 读取某档位 pack 字节数（全部分片合计）。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @returns 字节数，文件缺失返回 0
 */
export async function thumbPackSize(cacheRoot: string, size: ThumbSize): Promise<number> {
    let total = 0
    for (const part of [0, 1, 2, 3]) {
        try {
            total += (await stat(thumbPackPath(cacheRoot, size, part))).size
        } catch {
            // 分片不存在。
        }
    }
    return total
}
