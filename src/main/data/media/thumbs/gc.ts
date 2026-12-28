import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { thumbCacheSizes } from '../../database/cache-schema'
import { openThumbsCacheDatabase } from '../../database/thumbs'
import {
    ensureThumbPackIndex,
    invalidateThumbPackHealth,
    removeCorruptThumbPack,
} from './integrity'
import { listThumbEntries, rewriteThumbPack, withThumbPackLock, type ThumbEntry } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'
import { invalidateFdPool } from '../../io/fd-pool'
import { runWithIoBudget } from '../../io/scheduler'
import { invalidateThumbIndex } from './thumb-index'
import { invalidateLocalFileInspectionCache } from '../local-file'

/** 缩略图 pack 的物理版本信息。 */
export interface ThumbPackRevision {
    /** pack 字节数 */
    readonly size: number
    /** pack 最后修改时间（毫秒） */
    readonly mtimeMs: number
}

/** 垃圾回收结果。 */
export interface CompactResult {
    /** 回收的字节数 */
    readonly bytes: number
    /** 清理的死条目数 */
    readonly removed: number
}

/** 索引行。 */
interface IndexRow {
    readonly rowid: number
    readonly offset: number
    readonly length: number
    readonly crc32: number
}

/**
 * 生成缩略图 pack 版本键。
 *
 * @param revision pack 物理版本；文件缺失时为 null
 * @returns 版本键
 */
export function thumbPackRevision(revision: ThumbPackRevision | null): string {
    if (!revision) {
        return 'missing'
    }
    return `${String(revision.size)}-${String(revision.mtimeMs)}`
}

/**
 * 生成条目身份键。
 *
 * @param entry 条目
 * @returns 身份键
 */
function entryKey(entry: { offset: number; length: number; crc32: number }): string {
    return `${String(entry.offset)}:${String(entry.length)}:${String(entry.crc32)}`
}

/**
 * 压缩单个尺寸的 pack 文件，丢弃没有索引引用的字节。
 *
 * @param cacheRoot 缓存根
 * @param size 尺寸档位
 * @returns 回收结果
 */
export async function compactThumbPack(cacheRoot: string, size: ThumbSize): Promise<CompactResult> {
    const path = thumbPackPath(cacheRoot, size, 0)
    const health = await ensureThumbPackIndex(cacheRoot, size)
    if (!health.usable) {
        const bytes = health.size
        if (health.state !== 'missing') {
            removeCorruptThumbPack(cacheRoot, size)
        }
        return { bytes, removed: 0 }
    }
    const db = openThumbsCacheDatabase(cacheRoot)
    return withThumbPackLock(path, async () => {
        const physical = await listThumbEntries(path)
        const rows = db
            .prepare(
                `SELECT rowid, offset, length, crc32 FROM thumbs
                 WHERE size = ? AND state = 'ready' AND part = 0 AND offset IS NOT NULL
                       AND length IS NOT NULL AND crc32 IS NOT NULL ORDER BY offset ASC`,
            )
            .all(size) as unknown as IndexRow[]
        if (rows.length >= physical.length) {
            return { bytes: 0, removed: 0 }
        }
        const live = new Map<string, IndexRow>()
        for (const row of rows) {
            live.set(entryKey(row), row)
        }
        const keep: ThumbEntry[] = []
        const keepRows: IndexRow[] = []
        let deadBytes = 0
        for (const entry of physical) {
            const row = live.get(entryKey(entry))
            if (row) {
                keep.push(entry)
                keepRows.push(row)
            } else {
                deadBytes += entry.length
            }
        }
        if (keep.length === physical.length) {
            return { bytes: 0, removed: 0 }
        }
        const temporary = `${path}.compact-${String(process.pid)}-${String(Date.now())}`
        let rewritten: ThumbEntry[]
        try {
            rewritten = await rewriteThumbPack(path, temporary, keep)
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => undefined)
            throw error
        }
        await invalidateFdPool(path)
        await rename(temporary, path)
        invalidateLocalFileInspectionCache(path)
        const update = db.prepare(
            'UPDATE thumbs SET offset = ?, length = ?, crc32 = ?, state = ? WHERE rowid = ?',
        )
        const deleteRow = db.prepare('DELETE FROM thumbs WHERE rowid = ?')
        db.transaction(() => {
            const keepIds = new Set(keepRows.map((row) => row.rowid))
            for (const [index, row] of keepRows.entries()) {
                const entry = rewritten[index]
                if (entry) {
                    update.run(entry.offset, entry.length, entry.crc32, 'ready', row.rowid)
                }
            }
            for (const row of rows) {
                if (!keepIds.has(row.rowid)) {
                    deleteRow.run(row.rowid)
                }
            }
        })
        invalidateThumbPackHealth(cacheRoot, size)
        invalidateThumbIndex(cacheRoot, undefined, size)
        return { bytes: deadBytes, removed: physical.length - keep.length }
    })
}

/**
 * 压缩全部尺寸的 pack 文件。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录
 * @returns 汇总的回收结果
 */
export async function compactThumbPacks(dataDir: string): Promise<CompactResult> {
    const cacheRoot = join(dataDir, 'cache')
    let bytes = 0
    let removed = 0
    for (const size of thumbCacheSizes) {
        // 后台压缩走统一调度器的维护预算：不与应用交互/批处理争抢同一时窗的 I/O 启动额度。
        const result = await runWithIoBudget('maintenance', () => compactThumbPack(cacheRoot, size))
        invalidateThumbPackHealth(cacheRoot, size)
        bytes += result.bytes
        removed += result.removed
    }
    return { bytes, removed }
}
