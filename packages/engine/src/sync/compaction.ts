import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AppError } from '@picturex/contracts'
import { openAlbumPackage, type AlbumPackage } from '@picturex/core/album'
import type { AppDatabase } from '@picturex/core/db'
import { readJournalSealed, type JournalCheckpoint } from './journal'
import { applyJournalRecords } from './merge'
import { createSnapshot, fileSha256, type SnapshotResult } from './snapshot'

/** 压缩租约。 */
export interface CompactionLease {
    /** 持有租约的设备 */
    readonly deviceId: string
    /** 租约获取时间 */
    readonly acquiredAt: number
    /** 租约到期时间 */
    readonly expiresAt: number
}

/** 租约参数。 */
export interface LeaseOptions {
    /** 租期毫秒，默认 60 秒 */
    ttlMs?: number
    /** 当前时间，便于测试 */
    now?: number
}

/** 压缩参数。 */
export interface CompactAlbumOptions extends LeaseOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册根目录 */
    readonly root: string
    /** 当前设备 ID */
    readonly deviceId: string
    /** 指定修订号，缺省在原修订号上加一 */
    readonly revision?: number
}

/** 压缩结果。 */
export interface CompactAlbumResult {
    /** 新修订号 */
    readonly revision: number
    /** 新快照 */
    readonly snapshot: SnapshotResult
    /** 新清单包含的日志段 */
    readonly includedSegments: { device: string; file: string; sha256: string }[]
    /** 已删除的日志段路径 */
    readonly removedSegments: string[]
}

/**
 * 读取压缩租约文件。
 *
 * @param root 相册根目录
 * @returns 租约；文件缺失或非法返回 null
 */
export function readCompactionLease(root: string): CompactionLease | null {
    const path = join(root, '.px', 'metadata', 'compaction.json')
    if (!existsSync(path)) {
        return null
    }
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<CompactionLease>
        if (
            typeof raw.deviceId !== 'string' ||
            typeof raw.acquiredAt !== 'number' ||
            typeof raw.expiresAt !== 'number'
        ) {
            return null
        }
        return { deviceId: raw.deviceId, acquiredAt: raw.acquiredAt, expiresAt: raw.expiresAt }
    } catch {
        return null
    }
}

/**
 * 原子写入租约文件。
 *
 * @param root 相册根目录
 * @param lease 租约
 * @returns 无
 */
function writeCompactionLease(root: string, lease: CompactionLease): void {
    const path = join(root, '.px', 'metadata', 'compaction.json')
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(lease, null, 4)}\n`)
    renameSync(temporary, path)
}

/**
 * 尝试获取压缩租约。
 *
 * 投标用 `wx` 独占创建：文件已存在时不覆盖，先读取现持有者；
 * 只有租约过期（或本来就是自己）才接管，避免两个设备同时写入不同内容。
 *
 * @param root 相册根目录
 * @param deviceId 当前设备 ID
 * @param options 租约参数
 * @returns 成功返回租约；被其他设备持有时返回 null
 */
export function acquireCompactionLease(
    root: string,
    deviceId: string,
    options: LeaseOptions = {},
): CompactionLease | null {
    const now = options.now ?? Date.now()
    const ttlMs = options.ttlMs ?? 60_000
    const path = join(root, '.px', 'metadata', 'compaction.json')
    const lease: CompactionLease = { deviceId, acquiredAt: now, expiresAt: now + ttlMs }
    mkdirSync(dirname(path), { recursive: true })
    try {
        writeFileSync(path, `${JSON.stringify(lease, null, 4)}\n`, { flag: 'wx' })
        return lease
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EEXIST') {
            throw error
        }
    }
    const current = readCompactionLease(root)
    if (current && current.deviceId !== deviceId && current.expiresAt > now) {
        return null
    }
    writeCompactionLease(root, lease)
    return lease
}

/**
 * 续期自己持有的压缩租约。
 *
 * @param root 相册根目录
 * @param deviceId 当前设备 ID
 * @param options 租约参数
 * @returns 续期后的租约；非本人持有或已过期返回 null
 */
export function renewCompactionLease(
    root: string,
    deviceId: string,
    options: LeaseOptions = {},
): CompactionLease | null {
    const now = options.now ?? Date.now()
    const current = readCompactionLease(root)
    if (!current || current.deviceId !== deviceId || current.expiresAt <= now) {
        return null
    }
    const lease: CompactionLease = {
        deviceId,
        acquiredAt: current.acquiredAt,
        expiresAt: now + (options.ttlMs ?? 60_000),
    }
    writeCompactionLease(root, lease)
    return lease
}

/**
 * 释放压缩租约，仅本人持有者生效。
 *
 * @param root 相册根目录
 * @param deviceId 当前设备 ID
 * @returns 是否释放
 */
export function releaseCompactionLease(root: string, deviceId: string): boolean {
    const current = readCompactionLease(root)
    if (!current || current.deviceId !== deviceId) {
        return false
    }
    unlinkSync(join(root, '.px', 'metadata', 'compaction.json'))
    return true
}

/** 压缩游标在 kv 中的键前缀。 */
const compactionCheckpointPrefix = 'sync.compaction.'

/**
 * 读取压缩段级游标。
 *
 * 游标只记录已经合并进数据库的已封段；损坏或缺失时退化为空游标，
 * 最多多解析一轮历史段，不会影响合并结果的正确性。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 段级游标
 */
function readCompactionCheckpoint(database: AppDatabase, albumId: string): JournalCheckpoint {
    const row = database
        .prepare('SELECT value FROM kv WHERE key = ?')
        .get(`${compactionCheckpointPrefix}${albumId}`) as { value: string } | undefined
    if (!row) {
        return { version: 1, segments: {} }
    }
    try {
        const parsed = JSON.parse(row.value) as Partial<JournalCheckpoint>
        if (parsed.version !== 1 || typeof parsed.segments !== 'object' || !parsed.segments) {
            return { version: 1, segments: {} }
        }
        const segments: Record<string, { size: number; mtimeMs: number }> = {}
        for (const [path, value] of Object.entries(parsed.segments)) {
            if (
                typeof value === 'object' &&
                value !== null &&
                typeof value.size === 'number' &&
                typeof value.mtimeMs === 'number'
            ) {
                segments[path] = { size: value.size, mtimeMs: value.mtimeMs }
            }
        }
        return { version: 1, segments }
    } catch {
        return { version: 1, segments: {} }
    }
}

/**
 * 持久化压缩段级游标。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param checkpoint 已合并的段版本
 * @returns 无
 */
function writeCompactionCheckpoint(
    database: AppDatabase,
    albumId: string,
    checkpoint: JournalCheckpoint,
): void {
    database
        .prepare(
            `INSERT INTO kv (key, value) VALUES (?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        )
        .run(`${compactionCheckpointPrefix}${albumId}`, JSON.stringify(checkpoint))
}

/**
 * 原子写入相册清单。
 *
 * @param root 相册根目录
 * @param manifest 新清单
 * @returns 无
 */
function writeManifestAtomic(root: string, manifest: AlbumPackage['manifest']): void {
    const path = join(root, '.px', 'album.json')
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(manifest, null, 4)}\n`)
    renameSync(temporary, path)
}

/**
 * 压缩相册：生成新快照、切换清单指针并清理已合并日志段。
 *
 * @param options 压缩参数
 * @returns 压缩结果
 * @throws {AppError} 租约被占用时抛出
 */
export function compactAlbum(options: CompactAlbumOptions): CompactAlbumResult {
    const now = options.now ?? Date.now()
    const album = openAlbumPackage(options.root)
    const lease = acquireCompactionLease(options.root, options.deviceId, {
        ttlMs: options.ttlMs,
        now,
    })
    if (!lease) {
        throw new AppError('CONFLICT', '压缩租约已被其他设备占用')
    }

    try {
        const revision = options.revision ?? album.manifest.revision + 1
        // 只合并已封段：这些段内容不会再变，合并后可以安全删掉并写进快照。
        // 正在写的活动段留给后续同步/压缩，避免快照漏掉尚未合并的变更。
        const journal = readJournalSealed(
            options.root,
            readCompactionCheckpoint(options.database, album.manifest.id),
        )
        if (journal.records.length > 0) {
            applyJournalRecords(options.database, album.manifest.id, journal.records, { now })
        }
        const snapshot = createSnapshot(options.database, {
            albumId: album.manifest.id,
            deviceId: options.deviceId,
            revision,
            root: options.root,
            now,
        })

        const includedSegments: { device: string; file: string; sha256: string }[] = []
        /** 待清理段及其读取时的摘要；删除前要再校验文件未被追加。 */
        const removable: { path: string; sha256: string }[] = []
        for (const segment of journal.sealed) {
            const sha256 = fileSha256(segment.path)
            includedSegments.push({
                device: segment.device,
                file: segment.path.split(/[\\/]/).at(-1) ?? '',
                sha256,
            })
            removable.push({ path: segment.path, sha256 })
        }

        const maxRow = options.database
            .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM assets WHERE album_id = ?')
            .get(album.manifest.id) as { max_seq: number }
        const counts = options.database
            .prepare(
                `SELECT
                    (SELECT COUNT(*) FROM assets WHERE album_id = ? AND deleted_at IS NULL) AS assets,
                    (SELECT COUNT(*) FROM tags WHERE album_id = ?) AS tags`,
            )
            .get(album.manifest.id, album.manifest.id) as {
            assets: number
            tags: number
        }

        writeManifestAtomic(options.root, {
            ...album.manifest,
            revision,
            snapshot: snapshot.path
                .slice(options.root.length + 1)
                .split('\\')
                .join('/'),
            snapshotSha256: snapshot.sha256,
            includedSegments,
            counts: {
                assets: counts.assets,
                tags: counts.tags,
                pixivLinks: 0,
            },
            maxAssetSeq: maxRow.max_seq,
            updatedAt: now,
        })

        options.database
            .prepare('UPDATE albums SET revision = ?, last_synced_at = ? WHERE id = ?')
            .run(revision, now, album.manifest.id)

        // 快照可能耗时较长，删除前续期一次租约，避免在临界点被其它设备接管。
        renewCompactionLease(options.root, options.deviceId, { ttlMs: options.ttlMs, now })

        // 快照与清单都已落盘后再记游标：即便随后删除失败，下次也不会重复解析/合并这些段。
        writeCompactionCheckpoint(options.database, album.manifest.id, journal.checkpoint)

        const removedSegments: string[] = []
        for (const item of removable) {
            try {
                // 段在读取后被追加过就不要删：那些新记录还没进快照。
                if (fileSha256(item.path) !== item.sha256) {
                    continue
                }
                unlinkSync(item.path)
                removedSegments.push(item.path)
            } catch {
                continue
            }
        }

        return { revision, snapshot, includedSegments, removedSegments }
    } finally {
        releaseCompactionLease(options.root, options.deviceId)
    }
}
