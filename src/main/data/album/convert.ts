import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { albumIndexJsonSchema, AppError, type AlbumIndexJson } from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import {
    albumSchemaVersion,
    linkAlbumSchemaSql,
    normalAlbumSchemaSql,
} from '../database/album-schema'
import { openSqliteDatabase, type SqliteDatabase } from '../database/sqlite'
import { albumRecordLockDir, withAlbumWriteLock } from '../locks'
import { yieldToEventLoop } from '../util/async'
import { coreLogger } from '../util/logger'
import { nowSeconds } from '../util/time'
import { readAlbumMeta } from './album-meta'
import {
    bumpAlbumStoreRevision,
    closeAlbumStoreByPath,
    openAlbumStore,
    type AlbumStore,
} from './album-store'
import { discardAlbumIndexJsonState, writeAlbumIndexJson } from './index-json'
import { isLooseAlbum } from './loose'
import { albumDataDirOf, backupAlbumPackageData, createAlbumPackage } from './manifest'
import { getAlbumRecord, updateAlbumType, type AlbumRecord, type AlbumType } from './registry'

/** 形态转换目标。 */
export type AlbumKindTarget = 'owned' | 'linked'

/** 转换结果。 */
export interface ConvertAlbumResult {
    /** 形态是否真的发生变化；已处于目标形态时为 false */
    readonly changed: boolean
    /** 转换前类型 */
    readonly from: AlbumType
    /** 转换后类型 */
    readonly to: AlbumType
    /** 迁移的活动资产数 */
    readonly assets: number
}

/** 单批复制行数：保持在 SQLite 变量上限内，也在批间让出事件循环。 */
const copyChunkSize = 400

/** 相册内容迁移统计。 */
interface AlbumCopyStats {
    readonly assets: number
    readonly tags: number
    readonly maxFileId: number
}

/**
 * 转换相册形态：关联文件夹与内置相册（目录内带 `.px`）互相转换。
 *
 * 媒体文件始终原地保留，只迁移索引、标签、收藏与相册元数据。
 * `link -> normal` 在相册目录写入 `.px`；`normal -> link` 把数据迁移到数据根 `link.db`
 * 后移除 `.px`。转换期间同时持有新旧两种形态的相册写入锁，避免写入落到不同数据库。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param target 目标形态
 * @returns 转换结果
 * @throws {AppError} 相册不存在、全局相册、目录缺失、回收站非空或数据迁移失败时抛出
 */
export async function convertAlbumKind(
    database: AppDatabase,
    albumId: number,
    target: AlbumKindTarget,
): Promise<ConvertAlbumResult> {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    const targetType: AlbumType = target === 'owned' ? 'normal' : 'link'
    if (record.type === targetType) {
        return { changed: false, from: record.type, to: targetType, assets: 0 }
    }
    // 全局相册是所有外部文件的收容所，不能变成内置相册包。
    if (isLooseAlbum(record.type, record.path)) {
        throw new AppError('BAD_REQUEST', '全局相册不能转换形态')
    }
    const root = record.path.trim()
    if (root === '') {
        throw new AppError('BAD_REQUEST', '相册缺少目录，无法转换')
    }
    if (!isDirectory(root)) {
        throw new AppError('NOT_FOUND', '相册目录不存在')
    }
    if (targetType === 'normal') {
        return convertLinkedToOwned(database, record)
    }
    return convertOwnedToLinked(database, record)
}

/**
 * 判断路径是否为目录。
 *
 * @param path 绝对路径
 * @returns 是目录时为 true
 */
function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory()
    } catch {
        return false
    }
}

/**
 * 关联相册转为内置相册：在相册目录内创建 `.px` 并迁入全部索引数据。
 *
 * @param database 应用数据库
 * @param record 转换前的关联相册登记
 * @returns 转换结果
 */
async function convertLinkedToOwned(
    database: AppDatabase,
    record: AlbumRecord,
): Promise<ConvertAlbumResult> {
    const albumId = record.album_id
    const root = record.path
    const pxDir = albumDataDirOf(root)
    const indexDbPath = join(pxDir, 'index.db')
    const linkLockDir = albumRecordLockDir(database, record)
    return withAlbumWriteLock(linkLockDir, async () => {
        const locked = getAlbumRecord(database, albumId)
        if (!locked || locked.type !== 'link') {
            throw new AppError('CONFLICT', '相册形态已变化，请重试')
        }
        const now = nowSeconds()
        // 已有 `.px` 时先整目录备份：既能回滚，也不会覆盖其它相册的数据。
        let backupPath: string | null = null
        if (existsSync(pxDir)) {
            closeAlbumStoreByPath(indexDbPath)
            backupPath = backupAlbumPackageData(root, String(now))
        }
        let switched = false
        let assets = 0
        let migratedStore: AlbumStore | null = null
        try {
            createAlbumPackage(root, { name: locked.name, albumId, now })
            const converted = await withAlbumWriteLock(pxDir, async () => {
                const sourceStore = openAlbumStore(database, albumId)
                const meta = readAlbumMeta(database, albumId)
                const targetDb = openSqliteDatabase(indexDbPath, {
                    schema: normalAlbumSchemaSql,
                    schemaVersion: albumSchemaVersion,
                })
                let stats: AlbumCopyStats
                try {
                    stats = await copyAlbumData({
                        sourceStore,
                        targetDb,
                        targetType: 'normal',
                        albumId,
                    })
                    const index = buildAlbumIndex({
                        record: locked,
                        meta,
                        stats,
                        coverFileId: resolveCoverFileId(sourceStore, meta),
                        now,
                    })
                    writeAlbumIndexJson(pxDir, index)
                } finally {
                    targetDb.close()
                }
                updateAlbumType(database, albumId, 'normal', now)
                bumpAlbumStoreRevision(albumId)
                switched = true
                return { assets: stats.assets, store: sourceStore }
            })
            assets = converted.assets
            migratedStore = converted.store
        } catch (error) {
            if (!switched) {
                closeAlbumStoreByPath(indexDbPath)
                discardAlbumIndexJsonState(pxDir)
                removeDirectoryQuietly(pxDir)
                if (backupPath !== null && existsSync(backupPath)) {
                    try {
                        renameSync(backupPath, pxDir)
                    } catch (restoreError) {
                        coreLogger.warn('Failed to restore album backup after conversion', {
                            albumId,
                            backupPath,
                            message:
                                restoreError instanceof Error
                                    ? restoreError.message
                                    : String(restoreError),
                        })
                    }
                }
            }
            throw error
        }
        if (migratedStore !== null) {
            try {
                await clearLinkAlbumRows(migratedStore.db, albumId)
            } catch (error) {
                coreLogger.warn('Failed to clear migrated link album rows', {
                    albumId,
                    message: error instanceof Error ? error.message : String(error),
                })
            }
        }
        database.prepare('DELETE FROM kv WHERE key = ?').run(`link_ignored:${String(albumId)}`)
        return { changed: true, from: 'link', to: 'normal', assets }
    })
}

/**
 * 内置相册转为关联相册：把 `.px` 中的数据迁入数据根 `link.db` 后删除 `.px`。
 *
 * 关联相册不支持回收站，存在软删除资产时拒绝转换，避免清理 `.px` 时丢失回收站文件。
 *
 * @param database 应用数据库
 * @param record 转换前的内置相册登记
 * @returns 转换结果
 */
async function convertOwnedToLinked(
    database: AppDatabase,
    record: AlbumRecord,
): Promise<ConvertAlbumResult> {
    const albumId = record.album_id
    const root = record.path
    const pxDir = albumDataDirOf(root)
    const indexDbPath = join(pxDir, 'index.db')
    const linkDbPath = join(dirname(database.path), 'link.db')
    const linkLockDir = join(dirname(database.path), 'album-locks', `album-${String(albumId)}`)
    return withAlbumWriteLock(linkLockDir, async () => {
        const locked = getAlbumRecord(database, albumId)
        if (!locked || locked.type !== 'normal') {
            throw new AppError('CONFLICT', '相册形态已变化，请重试')
        }
        const now = nowSeconds()
        let assets = 0
        await withAlbumWriteLock(pxDir, async () => {
            const sourceStore = openAlbumStore(database, albumId)
            const trashCount = countTrashedAssets(sourceStore, albumId)
            if (trashCount > 0) {
                throw new AppError(
                    'CONFLICT',
                    `相册回收站还有 ${String(trashCount)} 个项目，请先恢复或清空后再转换`,
                )
            }
            const linkDb = openSqliteDatabase(linkDbPath, {
                schema: linkAlbumSchemaSql,
                schemaVersion: albumSchemaVersion,
            })
            let switched = false
            try {
                // 之前中断的转换可能留下孤儿行，先清掉再迁入。
                await clearLinkAlbumRows(linkDb, albumId)
                const meta = readAlbumMeta(database, albumId)
                const stats = await copyAlbumData({
                    sourceStore,
                    targetDb: linkDb,
                    targetType: 'link',
                    albumId,
                })
                const index = buildAlbumIndex({
                    record: locked,
                    meta,
                    stats,
                    coverFileId: resolveCoverFileId(sourceStore, meta),
                    now,
                })
                writeLinkAlbumMeta(linkDb, albumId, index)
                updateAlbumType(database, albumId, 'link', now)
                bumpAlbumStoreRevision(albumId)
                switched = true
                assets = stats.assets
            } catch (error) {
                if (!switched) {
                    try {
                        await clearLinkAlbumRows(linkDb, albumId)
                    } catch (cleanupError) {
                        coreLogger.warn('Failed to clear partial link album rows', {
                            albumId,
                            message:
                                cleanupError instanceof Error
                                    ? cleanupError.message
                                    : String(cleanupError),
                        })
                    }
                }
                throw error
            } finally {
                linkDb.close()
            }
        })
        // 记录已切到 linked，后续写入走 album-locks：先关闭旧库连接再移除 `.px`。
        closeAlbumStoreByPath(indexDbPath)
        discardAlbumIndexJsonState(pxDir)
        try {
            rmSync(pxDir, { recursive: true, force: true })
        } catch (error) {
            coreLogger.warn('Failed to remove album data directory after conversion', {
                albumId,
                pxDir,
                message: error instanceof Error ? error.message : String(error),
            })
        }
        return { changed: true, from: 'normal', to: 'link', assets }
    })
}

/**
 * 统计相册回收站（软删除）资产数。
 *
 * @param store 内置相册库
 * @param albumId 相册 ID
 * @returns 软删除资产数
 */
function countTrashedAssets(store: AlbumStore, albumId: number): number {
    const row = store
        .prepare(
            'SELECT COUNT(*) AS c FROM album_files WHERE album_id = ? AND deleted_at IS NOT NULL',
        )
        .get(albumId) as { c?: number } | undefined
    return Number(row?.c ?? 0)
}

/**
 * 找到可保留的封面资产 ID：封面资产已不存在或已删除时置空。
 *
 * @param store 来源相册库
 * @param meta 来源相册元数据
 * @returns 有效封面 ID 或 null
 */
function resolveCoverFileId(store: AlbumStore, meta: AlbumIndexJson | null): number | null {
    const coverFileId = meta?.coverFileId
    if (coverFileId === null || coverFileId === undefined) {
        return null
    }
    return store.getFile(coverFileId, false) ? coverFileId : null
}

/**
 * 构造迁移后的相册元数据，并按目标库重新核对计数与序号。
 *
 * @param options 相册登记、来源元数据、迁移统计、有效封面与当前时间
 * @returns 合法相册元数据
 */
function buildAlbumIndex(options: {
    readonly record: AlbumRecord
    readonly meta: AlbumIndexJson | null
    readonly stats: AlbumCopyStats
    readonly coverFileId: number | null
    readonly now: number
}): AlbumIndexJson {
    const { record, meta, stats, now } = options
    const maxFileId = Math.max(meta?.maxFileId ?? 0, stats.maxFileId)
    const sequence = meta?.sequence ?? { next: 1, blockSize: 256, updatedAt: now }
    return albumIndexJsonSchema.parse({
        album_id: record.album_id,
        name: record.name,
        formatVersion: 1,
        pixivMode: meta?.pixivMode ?? false,
        coverFileId: options.coverFileId,
        createdAt: record.created_at,
        updatedAt: now,
        revision: meta?.revision ?? 0,
        maxFileId,
        counts: { files: stats.assets, tags: stats.tags },
        sequence: {
            next: Math.max(sequence.next, maxFileId + 1),
            blockSize: sequence.blockSize,
            updatedAt: now,
        },
        snapshot: meta?.snapshot ?? { revision: 0, file: null, sha256: null, device: null },
        includedSegments: meta?.includedSegments ?? [],
    })
}

/**
 * 把相册元数据写入 `link.db.album_meta`。
 *
 * @param targetDb 关闭 WAL 的 link 库连接
 * @param albumId 相册 ID
 * @param index 相册元数据
 * @returns 无
 */
function writeLinkAlbumMeta(
    targetDb: SqliteDatabase,
    albumId: number,
    index: AlbumIndexJson,
): void {
    targetDb
        .prepare(
            `INSERT INTO main.album_meta (album_id, format_version, pixiv_mode, cover_file_id, revision,
                max_file_id, counts_json, sequence_json, snapshot_json, included_segments_json)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(album_id) DO UPDATE SET
                format_version = excluded.format_version,
                pixiv_mode = excluded.pixiv_mode,
                cover_file_id = excluded.cover_file_id,
                revision = excluded.revision,
                max_file_id = excluded.max_file_id,
                counts_json = excluded.counts_json,
                sequence_json = excluded.sequence_json,
                snapshot_json = excluded.snapshot_json,
                included_segments_json = excluded.included_segments_json`,
        )
        .run(
            albumId,
            index.pixivMode ? 1 : 0,
            index.coverFileId,
            index.revision,
            index.maxFileId,
            JSON.stringify(index.counts),
            JSON.stringify(index.sequence),
            JSON.stringify(index.snapshot),
            JSON.stringify(index.includedSegments),
        )
}

/**
 * 把来源相册的活动资产、扩展元数据、标签与标签关联复制到目标相册库。
 *
 * 只复制 `deleted_at IS NULL` 的资产；分块写入并在块间让出事件循环，
 * 避免大相册转换时整段占住主进程。
 *
 * @param options 来源库、目标库、目标类型与相册 ID
 * @returns 复制统计
 */
async function copyAlbumData(options: {
    readonly sourceStore: AlbumStore
    readonly targetDb: SqliteDatabase
    readonly targetType: AlbumType
    readonly albumId: number
}): Promise<AlbumCopyStats> {
    const { sourceStore, targetDb, targetType, albumId } = options
    const toNormal = targetType === 'normal'
    const selectFiles = sourceStore.prepare(
        `SELECT file_id, storage_key, mime, kind, size, added_at, sort_at, favorite
         FROM album_files
         WHERE album_id = ? AND deleted_at IS NULL AND file_id > ?
         ORDER BY file_id LIMIT ?`,
    )
    const selectExts = sourceStore.prepare(
        `SELECT e.file_id, e.width, e.height, e.duration_ms, e.sha256, e.phash, e.taken_at, e.meta_json
         FROM album_file_exts e
         WHERE e.album_id = ? AND e.file_id > ? AND e.file_id <= ?
           AND EXISTS (
               SELECT 1 FROM album_files f
               WHERE f.album_id = e.album_id AND f.file_id = e.file_id AND f.deleted_at IS NULL
           )
         ORDER BY e.file_id`,
    )
    const insertFile = targetDb.prepare(
        toNormal
            ? `INSERT INTO main.files (file_id, storage_key, mime, kind, size, added_at, sort_at, favorite, deleted_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`
            : `INSERT INTO main.files (album_id, file_id, storage_key, mime, kind, size, added_at, sort_at, favorite)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertExt = targetDb.prepare(
        toNormal
            ? `INSERT INTO main.file_exts (file_id, width, height, duration_ms, sha256, phash, taken_at, meta_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            : `INSERT INTO main.file_exts (album_id, file_id, width, height, duration_ms, sha256, phash, taken_at, meta_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )

    let lastFileId = 0
    let assets = 0
    let maxFileId = 0
    for (;;) {
        const files = selectFiles.all(albumId, lastFileId, copyChunkSize) as Record<
            string,
            unknown
        >[]
        if (files.length === 0) {
            break
        }
        const chunkLastId = Number(files[files.length - 1]?.['file_id'] ?? lastFileId)
        const exts = selectExts.all(albumId, lastFileId, chunkLastId) as Record<string, unknown>[]
        targetDb.transaction(() => {
            for (const row of files) {
                const values = [
                    Number(row['file_id']),
                    String(row['storage_key']),
                    String(row['mime']),
                    row['kind'] === 'video' ? 'video' : 'image',
                    Number(row['size'] ?? 0),
                    Number(row['added_at'] ?? 0),
                    Number(row['sort_at'] ?? 0),
                    Number(row['favorite'] ?? 0),
                ]
                if (toNormal) {
                    insertFile.run(...values)
                } else {
                    insertFile.run(albumId, ...values)
                }
            }
            for (const row of exts) {
                const values = [
                    Number(row['file_id']),
                    Number(row['width'] ?? 0),
                    Number(row['height'] ?? 0),
                    nullableNumber(row['duration_ms']),
                    nullableText(row['sha256']),
                    nullableText(row['phash']),
                    nullableNumber(row['taken_at']),
                    typeof row['meta_json'] === 'string' ? row['meta_json'] : '{}',
                ]
                if (toNormal) {
                    insertExt.run(...values)
                } else {
                    insertExt.run(albumId, ...values)
                }
            }
        })
        lastFileId = chunkLastId
        assets += files.length
        maxFileId = Math.max(maxFileId, chunkLastId)
        if (files.length < copyChunkSize) {
            break
        }
        await yieldToEventLoop()
    }

    const tags = sourceStore
        .prepare(
            `SELECT tag_id, name, name_key, display_name, display_names, color, created_at, updated_at
             FROM album_tags
             WHERE album_id = ?
             ORDER BY tag_id`,
        )
        .all(albumId) as Record<string, unknown>[]
    const insertTag = targetDb.prepare(
        toNormal
            ? `INSERT INTO main.tags (tag_id, name, name_key, display_name, display_names, color, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            : `INSERT INTO main.tags (album_id, tag_id, name, name_key, display_name, display_names, color, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (let start = 0; start < tags.length; start += copyChunkSize) {
        const chunk = tags.slice(start, start + copyChunkSize)
        targetDb.transaction(() => {
            for (const row of chunk) {
                const values = [
                    Number(row['tag_id']),
                    String(row['name']),
                    String(row['name_key']),
                    String(row['display_name']),
                    typeof row['display_names'] === 'string' ? row['display_names'] : '{}',
                    nullableText(row['color']),
                    Number(row['created_at'] ?? 0),
                    Number(row['updated_at'] ?? 0),
                ]
                if (toNormal) {
                    insertTag.run(...values)
                } else {
                    insertTag.run(albumId, ...values)
                }
            }
        })
        if (start + copyChunkSize < tags.length) {
            await yieldToEventLoop()
        }
    }

    const fileTags = sourceStore
        .prepare(
            `SELECT ft.file_id, ft.tag_id, ft.created_at
             FROM album_file_tags ft
             JOIN album_files f ON f.album_id = ft.album_id AND f.file_id = ft.file_id
             JOIN album_tags t ON t.album_id = ft.album_id AND t.tag_id = ft.tag_id
             WHERE ft.album_id = ? AND f.deleted_at IS NULL
             ORDER BY ft.file_id, ft.tag_id`,
        )
        .all(albumId) as Record<string, unknown>[]
    const insertFileTag = targetDb.prepare(
        toNormal
            ? `INSERT INTO main.file_tags (file_id, tag_id, created_at) VALUES (?, ?, ?)`
            : `INSERT INTO main.file_tags (album_id, file_id, tag_id, created_at) VALUES (?, ?, ?, ?)`,
    )
    for (let start = 0; start < fileTags.length; start += copyChunkSize) {
        const chunk = fileTags.slice(start, start + copyChunkSize)
        targetDb.transaction(() => {
            for (const row of chunk) {
                const values = [
                    Number(row['file_id']),
                    Number(row['tag_id']),
                    Number(row['created_at'] ?? 0),
                ]
                if (toNormal) {
                    insertFileTag.run(...values)
                } else {
                    insertFileTag.run(albumId, ...values)
                }
            }
        })
        if (start + copyChunkSize < fileTags.length) {
            await yieldToEventLoop()
        }
    }

    return { assets, tags: tags.length, maxFileId }
}

/**
 * 把可空数值列规范为 number 或 null。
 *
 * @param value 原始值
 * @returns 数值或 null
 */
function nullableNumber(value: unknown): number | null {
    if (value === null || value === undefined) {
        return null
    }
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
}

/**
 * 把可空文本列规范为 string 或 null。
 *
 * @param value 原始值
 * @returns 文本或 null
 */
function nullableText(value: unknown): string | null {
    return typeof value === 'string' ? value : null
}

/**
 * 清理 `link.db` 中某相册的全部行；文件行分块删除以配合 FTS 触发器。
 *
 * @param db link 库连接
 * @param albumId 相册 ID
 * @returns 无
 */
async function clearLinkAlbumRows(db: SqliteDatabase, albumId: number): Promise<void> {
    db.transaction(() => {
        db.prepare('DELETE FROM main.file_tags WHERE album_id = ?').run(albumId)
        db.prepare('DELETE FROM main.file_exts WHERE album_id = ?').run(albumId)
        db.prepare('DELETE FROM main.tags WHERE album_id = ?').run(albumId)
        db.prepare('DELETE FROM main.album_meta WHERE album_id = ?').run(albumId)
    })
    for (;;) {
        const deleted = db
            .prepare(
                `DELETE FROM main.files
                 WHERE album_id = ? AND file_id IN (
                     SELECT file_id FROM main.files WHERE album_id = ? LIMIT ?
                 )`,
            )
            .run(albumId, albumId, 1000)
        if (Number(deleted.changes) === 0) {
            break
        }
        await yieldToEventLoop()
    }
}

/**
 * 删除目录；失败时只记录日志。
 *
 * @param path 目录路径
 * @returns 无
 */
function removeDirectoryQuietly(path: string): void {
    try {
        rmSync(path, { recursive: true, force: true })
    } catch {
        // 回滚清理失败不覆盖原始异常，目录内残留数据不影响已恢复的相册登记。
    }
}
