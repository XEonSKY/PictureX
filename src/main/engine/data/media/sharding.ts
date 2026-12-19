/**
 * 媒体分片存储：布局约定、新写入键生成与旧相册一次性迁移。
 *
 * 新布局把普通相册（`kind='owned'`）的媒体文件放进相册根下的
 * `media/<两位十六进制分片>/`；分片取序号十六进制末两位（每 256 个资产循环一轮），
 * 大幅降低单目录文件数。关联相册与散装相册保留外部真实路径，不参与迁移。
 * `storage_key` 始终是相对相册媒体根的 POSIX 风格路径，旧键也继续可解析。
 */
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import type { AppDatabase } from '../database'
import { syncAlbumAssets } from '../album/album-db'
import { resolveMediaPath } from '../util/path-safety'

/** 分片目录名（相册根下，位于媒体根内）。 */
export const MEDIA_SHARD_DIR = 'media'

/** 迁移完成标记在 `kv` 表中的键前缀。 */
const MEDIA_SHARD_MARKER_PREFIX = 'media_shards_v1:'

/** 简化的日志接口。 */
export interface MediaShardLogger {
    /** 警告日志 */
    warn: (message: string, meta?: unknown) => void
}

/**
 * 由 8 位序号十六进制计算分片目录名。
 *
 * @param seqHex 序号十六进制串
 * @returns 两位小写十六进制分片名
 */
export function mediaShardOf(seqHex: string): string {
    return seqHex.toLowerCase().padStart(8, '0').slice(-2)
}

/**
 * 把旧存储键换算为分片存储键；已位于分片目录时原样返回。
 *
 * @param seqHex 序号十六进制串
 * @param legacyKey 旧相对存储键（可含反斜杠）
 * @returns 新的相对存储键
 */
export function shardedStorageKey(seqHex: string, legacyKey: string): string {
    const normalized = legacyKey.replace(/\\/g, '/')
    if (normalized.startsWith(`${MEDIA_SHARD_DIR}/`)) {
        return normalized
    }
    return `${MEDIA_SHARD_DIR}/${mediaShardOf(seqHex)}/${normalized.replace(/^\/+/, '')}`
}

/**
 * 判断存储键是否已经是分片布局。
 *
 * @param storageKey 相对存储键
 * @returns 已分片返回 true
 */
export function isShardedStorageKey(storageKey: string): boolean {
    return storageKey.replace(/\\/g, '/').startsWith(`${MEDIA_SHARD_DIR}/`)
}

/** 单个相册的分片迁移结果。 */
export interface MediaShardMigrationResult {
    /** 实际移动的文件数 */
    readonly moved: number
    /** 旧文件与新文件都不存在的条目数（仍会更新数据库键） */
    readonly missing: number
    /** 本次改写的资产行数 */
    readonly updated: number
    /** 相册此前已完成迁移（或不是普通相册），未做任何事 */
    readonly skipped: boolean
}

/** 单条待迁移记录。 */
interface MigrationPlan {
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
 * 把一个旧位置文件移动到分片位置，兼容跨卷与崩溃恢复。
 *
 * @param mediaRoot 媒体根
 * @param oldKey 旧存储键
 * @param newKey 新存储键
 * @returns 移动结果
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
                throw new Error(`目标分片位置已存在不同内容的文件：${newKey}（旧文件 ${oldKey}）`)
            }
            // 上次迁移已复制/改名但未来得及删除旧文件，或用户手动复制过：大小一致时清掉旧副本。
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
 * 把单个普通相册的媒体文件迁移到分片布局，并同步更新 app.db 与相册 index.db。
 *
 * 幂等且可断点续跑：每条记录按「旧键 → 新键」换算，文件已在新位置时只补数据库与索引；
 * 全部改完并同步索引后才写入 `kv` 完成标记。单个文件失败不会写入错误的键，
 * 但会让本次调用抛错且不写标记，下次启动重试。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param mediaRoot 相册媒体根绝对路径
 * @param options 并发数、批大小与日志
 * @returns 迁移结果
 */
export async function migrateAlbumMediaShards(
    database: AppDatabase,
    albumId: string,
    mediaRoot: string,
    options: { concurrency?: number; syncChunkSize?: number; logger?: MediaShardLogger } = {},
): Promise<MediaShardMigrationResult> {
    const skip: MediaShardMigrationResult = { moved: 0, missing: 0, updated: 0, skipped: true }
    const album = database
        .prepare('SELECT kind, root_path FROM albums WHERE id = ?')
        .get(albumId) as { kind: string; root_path: string } | undefined
    if (!album || album.kind !== 'owned' || album.root_path.trim() === '') {
        return skip
    }
    const markerKey = `${MEDIA_SHARD_MARKER_PREFIX}${albumId}`
    const marker = database.prepare('SELECT value FROM kv WHERE key = ?').get(markerKey)
    if (marker !== undefined) {
        return skip
    }
    void mediaRoot
    const rows = database
        .prepare('SELECT seq, seq_hex, storage_key FROM assets WHERE album_id = ? ORDER BY seq')
        .all(albumId) as unknown as { seq: number; seq_hex: string; storage_key: string }[]
    const plans: MigrationPlan[] = []
    for (const row of rows) {
        if (isAbsolute(row.storage_key)) {
            continue
        }
        const oldKey = row.storage_key.replace(/\\/g, '/')
        const newKey = shardedStorageKey(row.seq_hex, oldKey)
        if (newKey !== oldKey) {
            plans.push({ seq: row.seq, oldKey, newKey })
        }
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
    const chunkSize = Math.max(1, options.syncChunkSize ?? 500)
    for (let start = 0; start < rows.length; start += chunkSize) {
        const chunk = rows.slice(start, start + chunkSize).map((row) => row.seq)
        syncAlbumAssets(database, albumId, chunk)
    }
    if (failures.length > 0) {
        options.logger?.warn('媒体分片迁移部分失败，下次启动将重试', {
            albumId,
            failed: failures.length,
            sample: failures.slice(0, 3),
        })
        throw new Error(
            `媒体分片迁移失败 ${String(failures.length)} 项（相册 ${albumId}）：${failures[0] ?? ''}`,
        )
    }
    database
        .prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)')
        .run(markerKey, String(Date.now()))
    return { moved, missing, updated: applied.length, skipped: false }
}

/**
 * 迁移全部普通相册的媒体分片布局。
 *
 * 单册失败只记日志并继续其它相册，不阻断引擎启动；失败相册不会写完成标记，下次启动重试。
 *
 * @param database 应用数据库
 * @param logger 日志出口
 * @returns 合计迁移结果
 */
export async function migrateAllOwnedMediaShards(
    database: AppDatabase,
    logger?: MediaShardLogger,
): Promise<{ albums: number; moved: number; missing: number; updated: number }> {
    const albums = database
        .prepare("SELECT id, root_path FROM albums WHERE kind = 'owned' AND root_path <> ''")
        .all() as { id: string; root_path: string }[]
    let migratedAlbums = 0
    let moved = 0
    let missing = 0
    let updated = 0
    for (const album of albums) {
        try {
            const result = await migrateAlbumMediaShards(database, album.id, album.root_path, {
                logger,
            })
            if (!result.skipped) {
                migratedAlbums += 1
                moved += result.moved
                missing += result.missing
                updated += result.updated
            }
        } catch (error) {
            logger?.warn('相册媒体分片迁移失败', {
                albumId: album.id,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    return { albums: migratedAlbums, moved, missing, updated }
}
