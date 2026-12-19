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

/** 单册对账结果。 */
export interface OrphanAuditResult {
    /** 相册 ID */
    readonly albumId: string
    /** 磁盘扫描到的文件数 */
    readonly scanned: number
    /** 数据库登记的 storage_key 数 */
    readonly registered: number
    /** 未被引用的文件（相对媒体根路径） */
    readonly orphans: readonly string[]
}

/**
 * 递归收集目录下的普通文件（相对路径）。
 *
 * @param dir 当前目录
 * @param root 媒体根
 * @param out 输出数组
 * @param limit 截断上限
 * @returns 无
 */
async function collectRelative(
    dir: string,
    root: string,
    out: string[],
    limit: number,
): Promise<void> {
    if (out.length >= limit) {
        return
    }
    let entries
    try {
        entries = await readdir(dir, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        if (out.length >= limit) {
            return
        }
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
            await collectRelative(path, root, out, limit)
            continue
        }
        if (!entry.isFile()) {
            continue
        }
        out.push(relative(root, path).split('\\').join('/'))
    }
}

/**
 * 对单个相册做孤儿文件对账。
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
    const files: string[] = []
    await collectRelative(mediaRoot, mediaRoot, files, maxFilesPerAlbum)
    const rows = database
        .prepare('SELECT storage_key FROM assets WHERE album_id = ? AND deleted_at IS NULL')
        .all(albumId) as unknown as { storage_key: string }[]
    const registered = new Set(rows.map((row) => row.storage_key))
    const orphans = files.filter((file) => !registered.has(file))
    return {
        albumId,
        scanned: files.length,
        registered: registered.size,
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
        if (result === null || result.orphans.length === 0) {
            continue
        }
        logger.warn('发现未登记的孤儿媒体文件', {
            albumId: album.id,
            scanned: result.scanned,
            registered: result.registered,
            orphans: result.orphans.slice(0, 50),
            truncated: result.orphans.length > 50,
        })
    }
}
