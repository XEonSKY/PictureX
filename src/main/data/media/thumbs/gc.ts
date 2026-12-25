import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import type { AppDatabase } from '../../database'
import { thumbsPrepare } from '../../database/thumbs'
import {
    ensureThumbPackIndex,
    invalidateThumbPackHealth,
    removeCorruptThumbPack,
} from './integrity'
import { listThumbEntries, rewriteThumbPack, withThumbPackLock, type ThumbEntry } from './pack'
import { thumbPackPath, type ThumbSize } from './paths'

/** 所有缩略图尺寸档位。 */
const allSizes: readonly ThumbSize[] = [64, 256, 1024, 2048, 4096]

/** 缩略图 pack 的物理版本信息，用于让跨进程缓存随重写失效。 */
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
 * 压缩会用临时文件原子替换 pack，替换后大小或 mtime 变化，
 * 读取方把该键纳入缓存键即可让旧条目自动失效。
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
 * 生成条目身份键，用于把物理条目与索引行对上。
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
 * 只保留 `thumb_index` 中仍标记为 ready 的条目；重写采用临时文件 + 原子替换，
 * 并在同一事务里更新偏移，避免并发读取读到半成品。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存目录
 * @param size 尺寸档位
 * @returns 回收结果
 */
export async function compactThumbPack(
    database: AppDatabase,
    cacheRoot: string,
    size: ThumbSize,
): Promise<CompactResult> {
    const path = thumbPackPath(cacheRoot, size)
    // 先按完整性判断再动手：缺失或损坏的 pack 只重置索引并清理坏文件，
    // 不能让回收流程（清空回收站、清除缩略图）因一个坏文件整体失败。
    const health = ensureThumbPackIndex(database, cacheRoot, size)
    if (!health.usable) {
        const bytes = health.size
        if (health.state !== 'missing') {
            removeCorruptThumbPack(cacheRoot, size)
        }
        return { bytes, removed: 0 }
    }
    const physical = await listThumbEntries(path)
    const rows = thumbsPrepare(
        database,
        `SELECT rowid, offset, length, crc32 FROM thumb_index
             WHERE size = ? AND state = 'ready' AND offset IS NOT NULL
                   AND length IS NOT NULL AND crc32 IS NOT NULL
             ORDER BY offset ASC`,
    ).all(size) as unknown as IndexRow[]

    if (rows.length === 0) {
        // 索引里没有任何 ready 行但 pack 里有数据：说明索引先被打回了 pending，
        // 绝不是「可以整包删除」。旧实现在这里删掉整个 pack，一次索引重置就会
        // 让该档位的所有缩略图永久消失（只能重渲染全部原图才能恢复）。
        // 这里保持文件不动，交给预热重建索引与内容。
        return { bytes: 0, removed: 0 }
    }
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

    // 与追加共用同一把 pack 锁：否则并发预热/按需生成正在追加旧 pack 时，压缩重写会丢掉追加内容，
    // 且把并发新写的 ready 行一并打回 pending（ENG-14）。
    return withThumbPackLock(path, async () => {
        const temporary = `${path}.compact`
        // 先在临时文件完成整包重写：期间旧 pack 与旧偏移始终可读，不再把全库该档置 pending。
        let rewritten: Awaited<ReturnType<typeof rewriteThumbPack>>
        try {
            rewritten = await rewriteThumbPack(path, temporary, keep)
        } catch (error) {
            // 旧实现「先 pending 再重写」在失败时会留下 pending 安全态；失败路径同样补齐。
            // 只重置 ready 行：failed 行带冷却时间，改回 pending 会绕过失败冷却。
            thumbsPrepare(
                database,
                "UPDATE thumb_index SET state = 'pending' WHERE size = ? AND state = 'ready'",
            ).run(size)
            throw error
        }
        await rename(temporary, path)

        const update = thumbsPrepare(
            database,
            "UPDATE thumb_index SET offset = ?, length = ?, crc32 = ?, state = 'ready' WHERE rowid = ?",
        )
        try {
            // 改名后只在一个事务里完成 pending + 新偏移写回，把不可读窗口压到毫秒级。
            database.transaction(() => {
                thumbsPrepare(
                    database,
                    "UPDATE thumb_index SET state = 'pending' WHERE size = ? AND state = 'ready'",
                ).run(size)
                for (const [index, row] of keepRows.entries()) {
                    const entry = rewritten[index]
                    if (entry) {
                        update.run(entry.offset, entry.length, entry.crc32, row.rowid)
                    }
                }
            })
        } catch (error) {
            // 事务异常时把该档 ready 行标为 pending 触发重建，避免旧偏移读到新 pack。
            thumbsPrepare(
                database,
                "UPDATE thumb_index SET state = 'pending' WHERE size = ? AND state = 'ready'",
            ).run(size)
            throw error
        }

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
export async function compactThumbPacks(
    database: AppDatabase,
    dataDir: string,
): Promise<CompactResult> {
    const cacheRoot = join(dataDir, 'cache')
    let bytes = 0
    let removed = 0
    for (const size of allSizes) {
        // 该档位没有任何索引行时无需 ensure/list 整包：多数相册只用 256 一档，
        // 清空回收站不应为 5 个档位各扫一遍 pack 文件。
        const countRow = thumbsPrepare(
            database,
            'SELECT COUNT(*) AS count FROM thumb_index WHERE size = ?',
        ).get(size) as { count: number } | undefined
        if (Number(countRow?.count ?? 0) === 0) {
            continue
        }
        const result = await compactThumbPack(database, cacheRoot, size)
        // 重写 pack 后 revision 必然变化，健康缓存必须一起失效。
        invalidateThumbPackHealth(cacheRoot, size)
        bytes += result.bytes
        removed += result.removed
    }
    return { bytes, removed }
}
