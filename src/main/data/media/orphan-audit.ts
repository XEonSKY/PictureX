/**
 * 孤儿媒体文件对账。
 *
 * 导入中断、崩溃或手工搬动目录后，媒体根里可能留下没有 `assets.storage_key`
 * 引用的文件。这里只做**只读对账**：按相册媒体根反向收集磁盘文件，与
 * 数据库登记的 storage_key 求差集，把孤儿清单写进日志供人工确认。
 * 绝不在自动流程里删除这些文件——它们可能是用户尚未登记的内容。
 */
import { readdir, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type { AppDatabase } from '../database'

/** 对账日志出口：只要 warn 一个方法，避免反向依赖引擎入口形成环。 */
interface AuditLogger {
    warn: (message: string, meta?: Record<string, unknown>) => void
}

/** 单册对账的文件数上限：超大相册先截断，避免启动后台任务跑几分钟。 */
const maxFilesPerAlbum = 20_000

/** 日志里保留的孤儿样本上限：完整清单不驻留内存，只记录数量与少量样本。 */
const maxReportedOrphans = 50

/** 每扫描多少文件让出一次事件循环，避免大目录一次性阻塞主进程。 */
const yieldEveryFiles = 256

/** 单册对账结果。 */
export interface OrphanAuditResult {
    /** 相册 ID */
    readonly albumId: string
    /** 磁盘扫描到的文件数 */
    readonly scanned: number
    /** 数据库登记的 storage_key 数 */
    readonly registered: number
    /** 孤儿文件总数（不受样本上限影响） */
    readonly orphanCount: number
    /** 孤儿文件样本（最多 maxReportedOrphans 条，供日志人工确认） */
    readonly orphans: readonly string[]
}

/** 让出事件循环，避免连续 readdir/stat 占满主线程。 */
function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
}

/**
 * 对单个相册做流式孤儿文件对账。
 *
 * 采用显式栈迭代目录并按批次让出事件循环；扫描过程中即时判断孤儿，
 * 不再先把全部文件路径放进数组再求差集，避免大相册产生额外内存峰值。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param mediaRoot 媒体根目录
 * @returns 对账结果；媒体根不可读时为 null
 */
export async function auditAlbumOrphans(
    database: AppDatabase,
    albumId: string,
    mediaRoot: string,
): Promise<OrphanAuditResult | null> {
    try {
        await stat(mediaRoot)
    } catch {
        return null
    }
    const rows = database
        .prepare('SELECT storage_key FROM assets WHERE album_id = ? AND deleted_at IS NULL')
        .all(albumId) as unknown as { storage_key: string }[]
    const registered = new Set(rows.map((row) => row.storage_key))
    const stack: string[] = [mediaRoot]
    const orphans: string[] = []
    let scanned = 0
    let orphanCount = 0
    let sinceYield = 0
    while (stack.length > 0 && scanned < maxFilesPerAlbum) {
        const dir = stack.pop()
        if (!dir) {
            break
        }
        let entries
        try {
            entries = await readdir(dir, { withFileTypes: true })
        } catch {
            continue
        }
        for (const entry of entries) {
            if (scanned >= maxFilesPerAlbum) {
                break
            }
            const path = join(dir, entry.name)
            if (entry.isDirectory()) {
                // `.px` 是与媒体同处相册根的增强数据目录，不属于媒体文件。
                if (entry.name !== '.px') {
                    stack.push(path)
                }
                continue
            }
            if (!entry.isFile()) {
                continue
            }
            scanned += 1
            const key = relative(mediaRoot, path).split('\\').join('/')
            if (!registered.has(key)) {
                orphanCount += 1
                if (orphans.length < maxReportedOrphans) {
                    orphans.push(key)
                }
            }
            sinceYield += 1
            if (sinceYield >= yieldEveryFiles) {
                sinceYield = 0
                await yieldToEventLoop()
            }
        }
    }
    return {
        albumId,
        scanned,
        registered: registered.size,
        orphanCount,
        orphans,
    }
}

/**
 * 启动时对全部已登记相册做一次孤儿对账，结果只进日志。
 *
 * @param database 应用数据库
 * @param albums 相册列表（id 与媒体根）
 * @param logger 引擎日志
 * @returns 无
 */
export async function auditOrphanFiles(
    database: AppDatabase,
    albums: readonly { id: string; root_path: string }[],
    logger: AuditLogger,
): Promise<void> {
    for (const album of albums) {
        const result = await auditAlbumOrphans(database, album.id, album.root_path)
        if (result === null || result.orphanCount === 0) {
            continue
        }
        logger.warn('Unregistered orphan media files found', {
            albumId: album.id,
            scanned: result.scanned,
            registered: result.registered,
            orphanCount: result.orphanCount,
            orphans: result.orphans,
            truncated: result.orphanCount > result.orphans.length,
        })
    }
}
