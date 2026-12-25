/**
 * 普通相册的媒体扁平布局维护。
 *
 * 相册根本身就是用户可直接浏览的普通文件夹：媒体文件直接放在相册根下
 * （`storage_key` 即相对相册根的原始文件名，重名时追加序号后缀），
 * `.px` 只是同级的增强数据目录（索引、设置、回收站与留档）。
 * 历史版本曾把媒体搬进 `media/<两位十六进制>/` 分片目录；启动维护时这里把
 * 这类分片键幂等搬回相册根并同步 app.db 与 index.db，随后清理空的分片目录。
 * 关联相册与散装相册保留外部真实路径，不参与恢复。
 */
import { copyFile, mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { AppDatabase } from '../database'
import { syncAlbumAssets } from '../album/album-db'
import { isLooseAlbum } from '../album/loose'
import { legacyFlatStorageKey, resolveMediaPath } from '../util/path-safety'

/** 旧版分片目录名（位于相册根下，与 `.px` 同级）。 */
const LEGACY_SHARD_DIR = 'media'

/** 旧版分片存储键：`media/<两位小写十六进制>/<原相对键>`。 */
const LEGACY_SHARD_KEY = /^media\/([0-9a-f]{2})\/(.+)$/

/** 简化的日志接口。 */
export interface MediaLayoutLogger {
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
    /** 普通日志 */
    info?: (message: string, meta?: unknown) => void
}

/**
 * 由 8 位序号十六进制计算旧版分片目录名。
 *
 * @param seqHex 序号十六进制串
 * @returns 两位小写十六进制分片名
 */
export function mediaShardOf(seqHex: string): string {
    return seqHex.toLowerCase().padStart(8, '0').slice(-2)
}

/**
 * 把旧版分片存储键换算回相册根下的扁平存储键；不是分片键时原样返回。
 *
 * 仅当分片目录与序号十六进制末两位一致时才剥离前缀，避免误动用户自己的 `media/` 目录。
 *
 * @param seqHex 序号十六进制串
 * @param storageKey 当前相对存储键（可含反斜杠）
 * @returns 扁平存储键（POSIX 风格）
 */
export function unshardStorageKey(seqHex: string, storageKey: string): string {
    const normalized = storageKey.replace(/\\/g, '/')
    const match = LEGACY_SHARD_KEY.exec(normalized)
    if (match === null || match[1] !== mediaShardOf(seqHex)) {
        return normalized
    }
    return match[2] ?? normalized
}

/**
 * 判断存储键是否属于旧版分片布局。
 *
 * @param seqHex 序号十六进制串
 * @param storageKey 相对存储键
 * @returns 属于分片键时返回 true
 */
export function isShardedStorageKey(seqHex: string, storageKey: string): boolean {
    return unshardStorageKey(seqHex, storageKey) !== storageKey.replace(/\\/g, '/')
}

/** 单个相册的分片布局恢复结果。 */
export interface MediaLayoutRestoreResult {
    /** 实际搬回相册根的文件数 */
    readonly moved: number
    /** 旧分片位置与相册根都不存在的条目数（仍会还原数据库键） */
    readonly missing: number
    /** 本次改写的资产行数 */
    readonly updated: number
    /** 相册没有分片键（或不是普通相册），未做任何事 */
    readonly skipped: boolean
}

/** 单条待恢复记录。 */
interface RestorePlan {
    readonly seq: number
    readonly oldKey: string
    readonly newKey: string
}

/**
 * 读取文件状态；不存在或不可读时返回 null。
 *
 * @param path 文件绝对路径
 * @returns 状态或 null
 */
async function statOrNull(path: string): Promise<{ size: number } | null> {
    try {
        return await stat(path)
    } catch {
        return null
    }
}

/**
 * 把一个旧分片位置的文件搬回相册根下的扁平位置，兼容跨卷与崩溃恢复。
 *
 * @param mediaRoot 相册媒体根（相册根）
 * @param oldKey 旧分片存储键
 * @param newKey 扁平存储键
 * @returns 搬移结果
 * @throws {Error} 目标冲突、权限或 IO 失败时抛出
 */
async function moveMediaFile(
    mediaRoot: string,
    oldKey: string,
    newKey: string,
): Promise<'moved' | 'already' | 'missing'> {
    const oldPath = resolveMediaPath(mediaRoot, oldKey)
    const newPath = resolveMediaPath(mediaRoot, newKey)
    const [oldStat, newStat] = await Promise.all([statOrNull(oldPath), statOrNull(newPath)])
    if (newStat !== null) {
        if (oldStat !== null) {
            if (oldStat.size !== newStat.size) {
                throw new Error(`目标位置已存在不同内容的文件：${newKey}（旧分片文件 ${oldKey}）`)
            }
            // 上次恢复已复制/改名但未来得及删除旧文件：大小一致时清掉旧副本。
            await rm(oldPath, { force: true })
        }
        return 'already'
    }
    if (oldStat === null) {
        return 'missing'
    }
    await mkdir(dirname(newPath), { recursive: true })
    try {
        await rename(oldPath, newPath)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
            throw error
        }
        await copyFile(oldPath, newPath)
        await rm(oldPath, { force: true })
    }
    return 'moved'
}

/**
 * 自底向上删除空目录；目录非空或删除失败时返回 false。
 *
 * @param dir 目录绝对路径
 * @returns 该目录已被删除时返回 true
 */
async function pruneEmptyDirs(dir: string): Promise<boolean> {
    let entries
    try {
        entries = await readdir(dir, { withFileTypes: true })
    } catch {
        return false
    }
    let empty = true
    for (const entry of entries) {
        if (!entry.isDirectory()) {
            empty = false
            continue
        }
        const cleared = await pruneEmptyDirs(join(dir, entry.name))
        if (!cleared) {
            empty = false
        }
    }
    if (!empty) {
        return false
    }
    try {
        await rmdir(dir)
        return true
    } catch {
        return false
    }
}

/**
 * 把单个普通相册的媒体文件从旧分片布局搬回相册根扁平布局，并同步更新 app.db 与 index.db。
 *
 * 幂等且可断点续跑：每条记录按「分片键 → 扁平键」换算，文件已在相册根时只补数据库与索引。
 * 单个文件失败不会写入错误的键，但会让本次调用抛错，下次启动重试。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param mediaRoot 相册媒体根（相册根）绝对路径
 * @param options 并发数、批大小与日志
 * @returns 恢复结果
 */
export async function restoreAlbumMediaLayout(
    database: AppDatabase,
    albumId: string,
    mediaRoot: string,
    options: { concurrency?: number; syncChunkSize?: number; logger?: MediaLayoutLogger } = {},
): Promise<MediaLayoutRestoreResult> {
    const skip: MediaLayoutRestoreResult = { moved: 0, missing: 0, updated: 0, skipped: true }
    const album = database
        .prepare('SELECT kind, root_path FROM albums WHERE id = ?')
        .get(albumId) as { kind: string; root_path: string } | undefined
    if (!album || album.kind !== 'owned' || album.root_path.trim() === '') {
        return skip
    }
    const rows = database
        .prepare('SELECT seq, seq_hex, storage_key FROM assets WHERE album_id = ? ORDER BY seq')
        .all(albumId) as unknown as { seq: number; seq_hex: string; storage_key: string }[]
    const plans: RestorePlan[] = []
    for (const row of rows) {
        if (isAbsolute(row.storage_key)) {
            continue
        }
        const oldKey = row.storage_key.replace(/\\/g, '/')
        const newKey = unshardStorageKey(row.seq_hex, oldKey)
        if (newKey !== oldKey) {
            plans.push({ seq: row.seq, oldKey, newKey })
        }
    }
    if (plans.length === 0) {
        await pruneEmptyDirs(join(mediaRoot, LEGACY_SHARD_DIR))
        return skip
    }
    let moved = 0
    let missing = 0
    const failures: string[] = []
    const failedSeqs = new Set<number>()
    let cursor = 0
    const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 8))
    const workers = Array.from({ length: Math.min(concurrency, plans.length) }, async () => {
        for (;;) {
            const plan = plans[cursor]
            cursor += 1
            if (plan === undefined) {
                return
            }
            try {
                const outcome = await moveMediaFile(mediaRoot, plan.oldKey, plan.newKey)
                if (outcome === 'moved') {
                    moved += 1
                } else if (outcome === 'missing') {
                    missing += 1
                }
            } catch (error) {
                failedSeqs.add(plan.seq)
                failures.push(
                    `#${String(plan.seq)} ${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }
    })
    await Promise.all(workers)
    const applied = plans.filter((plan) => !failedSeqs.has(plan.seq))
    if (applied.length > 0) {
        const update = database.prepare(
            'UPDATE assets SET storage_key = ? WHERE album_id = ? AND seq = ?',
        )
        database.transaction(() => {
            for (const plan of applied) {
                update.run(plan.newKey, albumId, plan.seq)
            }
        })
    }
    // 索引同步覆盖该册全部资产：既写入本次改键，也修复「app.db 已改、index.db 未写」的崩溃残留。
    // 没有任何改键时不登记整册 outbox，避免每次启动为空相册写入大量同步任务。
    if (applied.length > 0) {
        const chunkSize = Math.max(1, options.syncChunkSize ?? 500)
        for (let start = 0; start < rows.length; start += chunkSize) {
            const chunk = rows.slice(start, start + chunkSize).map((row) => row.seq)
            syncAlbumAssets(database, albumId, chunk)
        }
    }
    if (failures.length > 0) {
        options.logger?.warn('媒体扁平布局恢复部分失败，下次启动将重试', {
            albumId,
            failed: failures.length,
            sample: failures.slice(0, 3),
        })
        throw new Error(
            `媒体扁平布局恢复失败 ${String(failures.length)} 项（相册 ${albumId}）：${failures[0] ?? ''}`,
        )
    }
    await pruneEmptyDirs(join(mediaRoot, LEGACY_SHARD_DIR))
    return { moved, missing, updated: applied.length, skipped: false }
}

/**
 * 恢复全部普通相册的媒体扁平布局。
 *
 * 单册失败只记日志并继续其它相册，不阻断引擎启动；失败相册下次启动自动重试。
 *
 * @param database 应用数据库
 * @param logger 日志出口
 * @returns 合计恢复结果
 */
export async function restoreAllOwnedMediaLayouts(
    database: AppDatabase,
    logger?: MediaLayoutLogger,
): Promise<{ albums: number; moved: number; missing: number; updated: number }> {
    const albums = database
        .prepare("SELECT id, root_path FROM albums WHERE kind = 'owned' AND root_path <> ''")
        .all() as { id: string; root_path: string }[]
    let restoredAlbums = 0
    let moved = 0
    let missing = 0
    let updated = 0
    for (const album of albums) {
        try {
            const result = await restoreAlbumMediaLayout(database, album.id, album.root_path, {
                logger,
            })
            if (!result.skipped) {
                restoredAlbums += 1
                moved += result.moved
                missing += result.missing
                updated += result.updated
            }
        } catch (error) {
            logger?.warn('相册媒体扁平布局恢复失败', {
                albumId: album.id,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    return { albums: restoredAlbums, moved, missing, updated }
}

/**
 * 修复关联相册中遗留的历史分片存储键。
 *
 * 旧版内置相册曾把媒体放在 `media/<分片>/` 下；转换成关联相册后文件被平铺回
 * 目录根，但资产行仍保存分片键，导致媒体解析全部指向不存在的位置、缩略图
 * 生成失败与界面反复占位。这里只修复「目录根已存在同名扁平文件」的记录，
 * 不改动任何外部文件，也不处理真正的分片子目录或全局散装相册。
 *
 * @param database 应用数据库
 * @param logger 日志出口
 * @returns 修复的相册数与改键的资产行数
 */
export async function repairLinkedLegacyStorageKeys(
    database: AppDatabase,
    logger?: MediaLayoutLogger,
): Promise<{ albums: number; updated: number }> {
    const albums = database
        .prepare("SELECT id, root_path FROM albums WHERE kind = 'linked' AND root_path <> ''")
        .all() as { id: string; root_path: string }[]
    let repairedAlbums = 0
    let updated = 0
    for (const album of albums) {
        if (isLooseAlbum('linked', album.root_path)) {
            continue
        }
        const root = resolve(album.root_path)
        let names: Set<string>
        try {
            const entries = await readdir(root, { withFileTypes: true })
            names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
        } catch {
            continue
        }
        const rows = database
            .prepare(
                `SELECT seq, seq_hex, storage_key FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND storage_key LIKE 'media/%'
                 ORDER BY seq`,
            )
            .all(album.id) as unknown as { seq: number; seq_hex: string; storage_key: string }[]
        const plans: { seq: number; oldKey: string; flatKey: string }[] = []
        for (const row of rows) {
            const flatKey = legacyFlatStorageKey(row.seq_hex, row.storage_key)
            if (flatKey !== null && names.has(flatKey)) {
                plans.push({ seq: row.seq, oldKey: row.storage_key, flatKey })
            }
        }
        if (plans.length === 0) {
            continue
        }
        const update = database.prepare(
            `UPDATE assets SET storage_key = ?
             WHERE album_id = ? AND seq = ? AND storage_key = ?`,
        )
        const chunkSize = 1000
        let changed = 0
        for (let start = 0; start < plans.length; start += chunkSize) {
            const chunk = plans.slice(start, start + chunkSize)
            database.transaction(() => {
                for (const plan of chunk) {
                    const result = update.run(plan.flatKey, album.id, plan.seq, plan.oldKey)
                    changed += Number(result.changes)
                }
            })
            await new Promise<void>((resolve) => {
                setImmediate(resolve)
            })
        }
        if (changed > 0) {
            repairedAlbums += 1
            updated += changed
            logger?.info?.('Repaired legacy sharded storage keys for linked album', {
                albumId: album.id,
                updated: changed,
            })
        }
    }
    return { albums: repairedAlbums, updated }
}
