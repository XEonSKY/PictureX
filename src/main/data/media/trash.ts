import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, rm, unlink } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { AppError } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { thumbsPrepare } from '../database/thumbs'
import { syncAlbumAssets } from '../album/album-db'
import { unbindAsset } from '../album/linked'
import { isPathInside } from '../util'
import { coreLogger } from '../util/logger'
import { queryInChunks } from '../util/in-chunks'
import { toUnixSeconds } from '../util/time'
import { withAlbumWriteLock } from '../locks'
import { compactThumbPacks } from './thumbs/gc'

/**
 * 回收站。
 *
 * 软删除时把媒体文件从媒体根移入相册数据目录的 `trash/`，让用户文件目录只保留
 * 仍在相册里的媒体；恢复时移回原位，彻底删除时物理清理。关联相册的源目录只读，
 * 不移动任何文件，删除即解绑。
 */

/** 回收站目录名，位于相册数据目录内。 */
const TRASH_DIR_NAME = 'trash'

/** 相册的存储布局。 */
interface AlbumLayout {
    /** 相册种类 */
    readonly kind: string
    /** 媒体根（相册根或关联源目录） */
    readonly mediaRoot: string
    /** 相册数据目录 */
    readonly dataDir: string
}

/** 待处理的资产行。 */
interface TrashAssetRow {
    /** 资产序号 */
    readonly seq: number
    /** 相对媒体根的存储键 */
    readonly storage_key: string
}

/** 软删除结果。 */
export interface DeleteAssetsResult {
    /** 已标记删除的资产数 */
    readonly deleted: number
    /** 实际移入回收站的文件数 */
    readonly moved: number
    /** 实际命中的资产序号，用于精确广播事件 */
    readonly seqs: number[]
}

/** 恢复失败的资产与原因。 */
interface RestoreAssetFailure {
    /** 资产序号 */
    readonly seq: number
    /** 失败原因 */
    readonly reason: string
}

/** 恢复结果。 */
export interface RestoreAssetsResult {
    /** 已恢复的资产数 */
    readonly restored: number
    /** 实际移回媒体根的文件数 */
    readonly moved: number
    /** 实际恢复的资产序号，用于精确广播事件 */
    readonly seqs: number[]
    /** 文件移回失败而未恢复的资产 */
    readonly failed: RestoreAssetFailure[]
}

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

/** 回收站清理失败的单个文件。 */
interface PurgeTrashFailure {
    /** 资产序号 */
    readonly seq: number
    /** 删除失败的路径 */
    readonly path: string
    /** 失败原因 */
    readonly reason: string
}

/** 回收站清理结果。 */
export interface PurgeAlbumTrashResult {
    /** 实际删除的资产行数 */
    readonly removed: number
    /** 重写缩略图 pack 后回收的字节数 */
    readonly reclaimedBytes: number
    /** 实际清理的资产序号，用于精确广播事件 */
    readonly seqs: number[]
    /** 物理文件删除失败的条目；仅存在失败时出现 */
    readonly failed?: PurgeTrashFailure[]
}

/** 回收站操作参数。 */
export interface TrashOperationOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 目标资产序号 */
    readonly seqs: readonly number[]
    /** 当前时间，便于测试 */
    readonly now?: number
}

/**
 * 计算相册回收站目录。
 *
 * @param dataDir 相册数据目录
 * @returns `trash` 目录绝对路径
 */
export function albumTrashDir(dataDir: string): string {
    return join(dataDir, TRASH_DIR_NAME)
}

/**
 * 计算某条资产在回收站中的文件名。
 *
 * 以 8 位十六进制序号作前缀，保证同一相册内不同资产即使同名也不会互相覆盖，
 * 同时保留原文件名便于用户在资源管理器里辨认。
 *
 * @param seq 资产序号
 * @param storageKey 相对媒体根的存储键
 * @returns 回收站文件名
 */
export function albumTrashFileName(seq: number, storageKey: string): string {
    return `${seq.toString(16).padStart(8, '0')}-${basename(storageKey)}`
}

/**
 * 读取相册的存储布局。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 布局；相册不存在时返回 null
 */
function albumLayoutOf(database: AppDatabase, albumId: string): AlbumLayout | null {
    const row = database
        .prepare('SELECT kind, root_path, data_dir FROM albums WHERE id = ?')
        .get(albumId) as { kind: string; root_path: string; data_dir: string } | undefined
    if (!row) {
        return null
    }
    // 示例相册等演示记录可能没有真实目录：此时只改数据库，不移动文件、也不加锁，
    // 避免把 `.px` 写进进程工作目录。
    const dataDir =
        row.data_dir.length > 0
            ? row.data_dir
            : row.root_path.length > 0
              ? join(row.root_path, '.px')
              : ''
    return {
        kind: row.kind,
        mediaRoot: row.root_path.length > 0 ? resolve(row.root_path) : '',
        dataDir,
    }
}

/**
 * 在相册写入锁内执行；没有可用数据目录时直接执行。
 *
 * @typeParam T 返回值类型
 * @param layout 相册布局
 * @param task 写操作
 * @returns 任务返回值
 */
function runLocked<T>(layout: AlbumLayout, task: () => Promise<T>): Promise<T> {
    return layout.dataDir.length > 0 ? withAlbumWriteLock(layout.dataDir, task) : task()
}

/**
 * 移动文件；跨盘（EXDEV）时退化为复制后删除。
 *
 * @param source 源路径
 * @param target 目标路径
 * @returns 无
 * @throws {Error} 目标已存在或移动失败时抛出
 */
async function moveFile(source: string, target: string, readyDirs?: Set<string>): Promise<void> {
    const dir = dirname(target)
    if (!readyDirs?.has(dir)) {
        await mkdir(dir, { recursive: true })
        readyDirs?.add(dir)
    }
    try {
        await rename(source, target)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
            throw error
        }
        await copyFile(source, target)
        await unlink(source)
    }
}

/**
 * 在目标目录内生成不冲突的文件名，占用时追加 `_1/_2/…` 后缀。
 *
 * @param target 期望路径
 * @returns 未被占用的路径
 */
function availablePath(target: string): string {
    if (!existsSync(target)) {
        return target
    }
    const dot = target.lastIndexOf('.')
    const stem = dot > target.lastIndexOf(sep) ? target.slice(0, dot) : target
    const ext = dot > target.lastIndexOf(sep) ? target.slice(dot) : ''
    let index = 1
    for (;;) {
        const candidate = `${stem}_${String(index)}${ext}`
        if (!existsSync(candidate)) {
            return candidate
        }
        index += 1
    }
}

/**
 * 定位待恢复资产的现存文件。
 *
 * 先看回收站，再看媒体根：删除是「先改数据库、后移文件」，移动失败时
 * 记录已删除但文件仍在原位，恢复必须能把这种行找回并继续使用原存储键。
 *
 * @param layout 相册布局
 * @param trashDir 回收站目录
 * @param row 待恢复的资产行
 * @returns 现存文件路径；两处都不存在时返回 null
 */
function resolveTrashSource(
    layout: AlbumLayout,
    trashDir: string,
    row: TrashAssetRow,
): string | null {
    const trashed = join(trashDir, albumTrashFileName(row.seq, row.storage_key))
    if (existsSync(trashed)) {
        return trashed
    }
    const original = resolve(layout.mediaRoot, row.storage_key)
    return isPathInside(layout.mediaRoot, original) && existsSync(original) ? original : null
}

/**
 * 把资产软删除：标记删除时间，普通相册的媒体文件移入回收站。
 *
 * 关联相册只在本地解绑，源目录里的文件一个字节都不动。整批操作在相册写入锁内
 * 串行执行：先提交删除标记，再把文件移入回收站；事务失败时文件原封不动，
 * 移动失败时文件留在原位且恢复流程仍能找到它。
 *
 * @param options 操作参数
 * @returns 删除与移动数量
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export async function deleteAssets(options: TrashOperationOptions): Promise<DeleteAssetsResult> {
    const layout = albumLayoutOf(options.database, options.albumId)
    if (!layout) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    return runLocked(layout, () => deleteAssetsLocked(layout, options))
}

/**
 * 在已持有相册写入锁的前提下把资产软删除。
 *
 * 导入流程需要「先删旧条目、再写新条目」且全程持有同一把锁，
 * 因此删除逻辑单独暴露，避免在同一把锁上重入等待。
 *
 * @param layout 相册布局
 * @param options 操作参数
 * @returns 删除与移动数量
 */
async function deleteAssetsLocked(
    layout: AlbumLayout,
    options: TrashOperationOptions,
): Promise<DeleteAssetsResult> {
    const seqs = [...new Set(options.seqs)]
    if (seqs.length === 0) {
        return { deleted: 0, moved: 0, seqs: [] }
    }
    const now = options.now ?? Date.now()
    {
        const rows = queryInChunks(seqs, (placeholders, batch) =>
            options.database
                .prepare(
                    `SELECT seq, storage_key FROM assets
                     WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})
                     ORDER BY seq ASC`,
                )
                .all(options.albumId, ...batch),
        ).flat() as unknown as TrashAssetRow[]
        rows.sort((left, right) => left.seq - right.seq)
        if (rows.length === 0) {
            return { deleted: 0, moved: 0, seqs: [] }
        }
        if (layout.kind === 'linked') {
            // 关联/散装相册的媒体根是用户源目录：删除只解绑登记，绝不移动或改写源文件。
            const deleted = options.database.transaction(() => {
                for (const row of rows) {
                    unbindAsset(options.database, options.albumId, row.seq)
                }
                return rows.length
            })
            syncAlbumAssets(
                options.database,
                options.albumId,
                rows.map((row) => row.seq),
            )
            return { deleted, moved: 0, seqs: rows.map((row) => row.seq) }
        }
        // 先提交数据库、再移动文件：事务失败时文件仍留在原位，界面报失败也不会
        // 出现「记录还在、文件却已经进了回收站」的半删除状态。
        const deleted = options.database.transaction(() => {
            const update = options.database.prepare(
                `UPDATE assets SET deleted_at = ?
                 WHERE album_id = ? AND seq = ? AND deleted_at IS NULL`,
            )
            let count = 0
            for (const row of rows) {
                const result = update.run(toUnixSeconds(now), options.albumId, row.seq) as {
                    changes: number | bigint
                }
                count += Number(result.changes)
            }
            return count
        })
        syncAlbumAssets(
            options.database,
            options.albumId,
            rows.map((row) => row.seq),
        )
        let moved = 0
        if (layout.kind === 'owned') {
            const trashDir = albumTrashDir(layout.dataDir)
            // 文件移动按有限并发执行，大批量删除不再逐文件串行等待；
            // 目录由 moveFile 按需创建一次（没有可移动文件时不创建空 trash 目录）。
            const readyDirs = new Set<string>()
            const moveConcurrency = Math.min(8, rows.length)
            let cursor = 0
            const workers = Array.from({ length: moveConcurrency }, async () => {
                for (;;) {
                    const row = rows[cursor]
                    cursor += 1
                    if (row === undefined) {
                        return
                    }
                    const source = resolve(layout.mediaRoot, row.storage_key)
                    if (!isPathInside(layout.mediaRoot, source) || !existsSync(source)) {
                        continue
                    }
                    try {
                        await moveFile(
                            source,
                            join(trashDir, albumTrashFileName(row.seq, row.storage_key)),
                            readyDirs,
                        )
                        moved += 1
                    } catch {
                        // 移动失败时记录已经是删除状态：恢复流程先看回收站、再看原位，
                        // 文件留在原位的行会被原位找回并重新绑定同一存储键。
                    }
                }
            })
            await Promise.all(workers)
        }
        return { deleted, moved, seqs: rows.map((row) => row.seq) }
    }
}

/**
 * 为导入流程提供「已持锁」软删除。
 *
 * @param options 操作参数；调用方必须已持有该相册的写入锁
 * @returns 删除与移动数量
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export async function deleteAssetsWithinLock(
    options: TrashOperationOptions,
): Promise<DeleteAssetsResult> {
    const layout = albumLayoutOf(options.database, options.albumId)
    if (!layout) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    return deleteAssetsLocked(layout, options)
}

/**
 * 从回收站恢复资产：标记改回未删除，并把媒体文件移回媒体根。
 *
 * 目标位置被占用时追加 `_1/_2` 后缀；回收站里找不到文件（例如用户手动清理）时
 * 只恢复数据库状态，交给后续「文件缺失」提示处理。
 *
 * @param options 操作参数
 * @returns 恢复与移动数量
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export async function restoreAssets(options: TrashOperationOptions): Promise<RestoreAssetsResult> {
    const layout = albumLayoutOf(options.database, options.albumId)
    if (!layout) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    const seqs = [...new Set(options.seqs)]
    if (seqs.length === 0) {
        return { restored: 0, moved: 0, seqs: [], failed: [] }
    }
    return runLocked(layout, async () => {
        const rows = queryInChunks(seqs, (placeholders, batch) =>
            options.database
                .prepare(
                    `SELECT seq, storage_key FROM assets
                     WHERE album_id = ? AND deleted_at IS NOT NULL AND seq IN (${placeholders})
                     ORDER BY seq ASC`,
                )
                .all(options.albumId, ...batch),
        ).flat() as unknown as TrashAssetRow[]
        rows.sort((left, right) => left.seq - right.seq)
        if (rows.length === 0) {
            return { restored: 0, moved: 0, seqs: [], failed: [] }
        }
        let moved = 0
        /** 已确保存在的目标目录，避免每个文件都重复 mkdir。 */
        const readyDirs = new Set<string>()
        /** 目标位置被占用而改了名的资产：文件新路径必须回写库中，否则记录与磁盘不一致。 */
        const renamed = new Map<number, { storageKey: string; filename: string }>()
        /** 文件已就位、可以恢复数据库状态的资产。 */
        const restorable: TrashAssetRow[] = []
        const failed: RestoreAssetFailure[] = []
        if (layout.kind !== 'owned') {
            restorable.push(...rows)
        } else {
            const trashDir = albumTrashDir(layout.dataDir)
            for (const row of rows) {
                /** 回收站里的文件；删除后移动失败时文件仍在媒体根。 */
                const source = resolveTrashSource(layout, trashDir, row)
                if (source === null) {
                    // 两处都没有文件：按既有约定只恢复数据库记录，交给文件缺失提示处理。
                    restorable.push(row)
                    continue
                }
                const target = resolve(layout.mediaRoot, row.storage_key)
                if (!isPathInside(layout.mediaRoot, target)) {
                    failed.push({ seq: row.seq, reason: '存储路径超出相册目录' })
                    continue
                }
                if (source === target) {
                    // 文件本来就在原位（删除时移动失败）时无需再搬，直接恢复记录。
                    restorable.push(row)
                    continue
                }
                try {
                    const destination = availablePath(target)
                    await moveFile(source, destination, readyDirs)
                    moved += 1
                    if (destination !== target) {
                        renamed.set(row.seq, {
                            storageKey: relative(layout.mediaRoot, destination)
                                .split(sep)
                                .join('/'),
                            filename: basename(destination),
                        })
                    }
                    restorable.push(row)
                } catch (error) {
                    // 移回失败保持回收站文件与数据库删除标记，用户可再次尝试。
                    failed.push({
                        seq: row.seq,
                        reason: error instanceof Error ? error.message : String(error),
                    })
                }
            }
        }
        const restoredSeqs = restorable.map((row) => row.seq)
        const restored = options.database.transaction(() => {
            const update = options.database.prepare(
                `UPDATE assets SET deleted_at = NULL
                 WHERE album_id = ? AND seq = ? AND deleted_at IS NOT NULL`,
            )
            const updatePath = options.database.prepare(
                `UPDATE assets SET storage_key = ?, filename = ?
                 WHERE album_id = ? AND seq = ?`,
            )
            let count = 0
            for (const row of restorable) {
                const result = update.run(options.albumId, row.seq) as {
                    changes: number | bigint
                }
                count += Number(result.changes)
                const next = renamed.get(row.seq)
                if (next) {
                    updatePath.run(next.storageKey, next.filename, options.albumId, row.seq)
                }
            }
            return count
        })
        syncAlbumAssets(options.database, options.albumId, restoredSeqs)
        return { restored, moved, seqs: restoredSeqs, failed }
    })
}

/**
 * 物理清理相册回收站：删除媒体文件（回收站或原位置）及其数据库记录。
 *
 * 文件路径必须位于媒体根或回收站目录内，越界存储键只清理数据库行、不删除文件；
 * 文件缺失或删除失败均不中断，返回数据库实际删除的资产行数。
 *
 * @param options 清理参数
 * @returns 清理结果
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export async function purgeAlbumTrash(
    options: PurgeAlbumTrashOptions,
): Promise<PurgeAlbumTrashResult> {
    const layout = albumLayoutOf(options.database, options.albumId)
    if (!layout) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    const seqs = options.seqs
    if (seqs !== undefined && seqs.length === 0) {
        return { removed: 0, reclaimedBytes: 0, seqs: [] }
    }

    const outcome = await runLocked(layout, async () => {
        const rows =
            seqs === undefined
                ? (options.database
                      .prepare(
                          `SELECT seq, storage_key FROM assets
                           WHERE album_id = ? AND deleted_at IS NOT NULL
                           ORDER BY seq ASC`,
                      )
                      .all(options.albumId) as unknown as TrashAssetRow[])
                : (queryInChunks(seqs, (placeholders, batch) =>
                      options.database
                          .prepare(
                              `SELECT seq, storage_key FROM assets
                               WHERE album_id = ? AND deleted_at IS NOT NULL AND seq IN (${placeholders})
                               ORDER BY seq ASC`,
                          )
                          .all(options.albumId, ...batch),
                  ).flat() as unknown as TrashAssetRow[])
        rows.sort((left, right) => left.seq - right.seq)
        if (rows.length === 0) {
            return { removed: 0, rows, failed: [] as PurgeTrashFailure[] }
        }

        // 注意：thumbs.thumb_index 通过 ATTACH 挂在同一连接上，但 app.db 是 WAL 且跨库提交无原子性保证；
        // 崩溃时可能残留索引死条目，依赖缩略图完整性扫描（ensureThumbPackIndex）在下次预热时自愈（ENG-23）。
        const removed = options.database.transaction(() => {
            const deleteAsset = options.database.prepare(
                'DELETE FROM assets WHERE album_id = ? AND seq = ?',
            )
            const deleteTags = options.database.prepare(
                'DELETE FROM asset_tags WHERE album_id = ? AND asset_seq = ?',
            )
            const deleteThumbs = thumbsPrepare(
                options.database,
                'DELETE FROM thumb_index WHERE album_id = ? AND asset_seq = ?',
            )
            let count = 0
            for (const row of rows) {
                const result = deleteAsset.run(options.albumId, row.seq) as {
                    changes: number | bigint
                }
                count += Number(result.changes)
                deleteTags.run(options.albumId, row.seq)
                deleteThumbs.run(options.albumId, row.seq)
            }
            return count
        })

        syncAlbumAssets(
            options.database,
            options.albumId,
            rows.map((row) => row.seq),
        )

        // 先提交数据库再删除文件：删除失败只会留下孤儿文件，
        // 不会出现「文件已消失但记录仍在」的坏状态。
        const trashDir = albumTrashDir(layout.dataDir)
        const failed: PurgeTrashFailure[] = []
        for (const row of rows) {
            const candidates = [join(trashDir, albumTrashFileName(row.seq, row.storage_key))]
            // 关联相册的媒体根就是用户源目录：物理清理绝不能碰源文件，只清理回收站副本。
            if (layout.kind === 'owned') {
                const original = resolve(layout.mediaRoot, row.storage_key)
                if (isPathInside(layout.mediaRoot, original)) {
                    candidates.push(original)
                }
            }
            for (const path of candidates) {
                try {
                    await rm(path, { force: true })
                } catch (error) {
                    // 删除失败不能静默吞掉：返回给前端并保留日志，用户可据此重试或排查占用。
                    const reason = error instanceof Error ? error.message : String(error)
                    failed.push({ seq: row.seq, path, reason })
                    coreLogger.warn('Failed to remove purged asset file', {
                        albumId: options.albumId,
                        seq: row.seq,
                        path,
                        error: reason,
                    })
                }
            }
        }
        return { removed, rows, failed }
    })

    // 没有实际删除任何行时不必扫描并重写缩略图 pack。
    if (outcome.removed === 0) {
        return { removed: 0, reclaimedBytes: 0, seqs: [] }
    }
    let reclaimedBytes = 0
    if (options.dataDir !== undefined) {
        try {
            reclaimedBytes = (await compactThumbPacks(options.database, options.dataDir)).bytes
        } catch (error) {
            // 数据库删除已提交，缩略图回收失败不能把整体清理伪装成失败导致用户重复操作。
            coreLogger.warn('Failed to compact thumb packs after trash purge', {
                albumId: options.albumId,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    return {
        removed: outcome.removed,
        reclaimedBytes,
        seqs: outcome.rows.map((row) => row.seq),
        ...(outcome.failed.length > 0 ? { failed: outcome.failed } : {}),
    }
}
