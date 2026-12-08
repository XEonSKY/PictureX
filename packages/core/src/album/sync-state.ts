import { existsSync, mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { albumIndexDatabasePath, indexDatabaseSchema } from './album-db'

/**
 * 在索引库上执行一段操作，用完立即关闭。
 *
 * 序号/状态是低频读写；短连接避免测试删除临时目录时被缓存句柄占住，
 * 也让状态写入不必与索引查询共享同一个长连接。
 */
function withIndex<T>(dataDir: string, task: (db: DatabaseSync) => T): T {
    if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true })
    }
    const db = new DatabaseSync(albumIndexDatabasePath(dataDir))
    try {
        db.exec('PRAGMA busy_timeout = 5000')
        db.exec('PRAGMA journal_mode = DELETE')
        db.exec('PRAGMA synchronous = NORMAL')
        db.exec(indexDatabaseSchema)
        return task(db)
    } finally {
        db.close()
    }
}

/**
 * 相册机器状态（序号、快照指针、计数）。
 *
 * 多设备同步与网络盘已不再支持，`sync.db` 随之移除；这些低频状态统一放在
 * `index.db.meta`，与权威索引同库同事务，`album.json` 只保留人类可读设置。
 */

/** 读取 meta 值。 */
function readMeta(dataDir: string, key: string): string | undefined {
    const row = withIndex(dataDir, (db) =>
        db.prepare('SELECT value FROM meta WHERE key = ?').get(key),
    ) as { value: string } | undefined
    return row?.value
}

/** 写入 meta 值。 */
function writeMeta(dataDir: string, key: string, value: string): void {
    withIndex(dataDir, (db) => {
        db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
    })
}

/** 读取多个 meta 键。 */
export function readMetaMap(dataDir: string, keys: readonly string[]): Map<string, string> {
    return withIndex(dataDir, (db) => {
        const statement = db.prepare('SELECT value FROM meta WHERE key = ?')
        const result = new Map<string, string>()
        for (const key of keys) {
            const row = statement.get(key) as { value: string } | undefined
            if (row) {
                result.set(key, row.value)
            }
        }
        return result
    })
}

/** 序号状态。 */
export interface SequenceState {
    /** 下一个可分配序号 */
    readonly next: number
    /** 块大小 */
    readonly blockSize: number
    /** 更新时间 */
    readonly updatedAt: number
}

/**
 * 读取序号状态。
 *
 * @param dataDir 相册数据目录
 * @returns 序号状态；未分配过时为默认值
 */
export function readSequenceState(dataDir: string): SequenceState {
    const next = Number(readMeta(dataDir, 'sequence_next') ?? '1')
    const blockSize = Number(readMeta(dataDir, 'sequence_block_size') ?? '256')
    const updatedAt = Number(readMeta(dataDir, 'sequence_updated_at') ?? '0')
    return {
        next: Number.isInteger(next) && next > 0 ? next : 1,
        blockSize: Number.isInteger(blockSize) && blockSize > 0 ? blockSize : 256,
        updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
    }
}

/**
 * 写入序号状态。
 *
 * @param dataDir 相册数据目录
 * @param state 序号状态
 * @returns 无
 */
export function writeSequenceState(dataDir: string, state: SequenceState): void {
    withIndex(dataDir, (db) => {
        db.exec('BEGIN IMMEDIATE')
        try {
            const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
            put.run('sequence_next', String(state.next))
            put.run('sequence_block_size', String(state.blockSize))
            put.run('sequence_updated_at', String(state.updatedAt))
            db.exec('COMMIT')
        } catch (error) {
            db.exec('ROLLBACK')
            throw error
        }
    })
}

/** 已合并日志段（历史字段，仅迁移时保留兼容）。 */
export interface SyncIncludedSegment {
    readonly device: string
    readonly file: string
    readonly sha256: string
}

/** 相册状态快照。 */
export interface AlbumState {
    readonly revision: number
    readonly snapshot: string | null
    readonly snapshotSha256: string | null
    readonly snapshotDevice: string | null
    readonly includedSegments: readonly SyncIncludedSegment[]
    readonly counts: { readonly assets: number; readonly tags: number; readonly pixivLinks: number }
    readonly maxAssetSeq: number
}

/** 解析 JSON。 */
function parseJson(raw: string | undefined): unknown {
    if (raw === undefined) {
        return undefined
    }
    try {
        return JSON.parse(raw) as unknown
    } catch {
        return undefined
    }
}

/**
 * 读取相册状态。
 *
 * @param dataDir 相册数据目录
 * @returns 状态；缺失字段按默认值补齐
 */
export function readAlbumState(dataDir: string): AlbumState {
    const meta = readMetaMap(dataDir, [
        'snapshot_revision',
        'snapshot_file',
        'snapshot_sha256',
        'snapshot_device',
        'included_segments',
        'counts',
        'max_asset_seq',
    ])
    const revision = Number(meta.get('snapshot_revision') ?? '0')
    const maxAssetSeq = Number(meta.get('max_asset_seq') ?? '0')
    const segmentsRaw = parseJson(meta.get('included_segments'))
    const includedSegments: SyncIncludedSegment[] = []
    if (Array.isArray(segmentsRaw)) {
        for (const item of segmentsRaw) {
            const candidate = item as Partial<SyncIncludedSegment>
            if (
                typeof candidate.device === 'string' &&
                typeof candidate.file === 'string' &&
                typeof candidate.sha256 === 'string'
            ) {
                includedSegments.push({
                    device: candidate.device,
                    file: candidate.file,
                    sha256: candidate.sha256,
                })
            }
        }
    }
    const countsRaw = parseJson(meta.get('counts'))
    const counts =
        countsRaw !== null && typeof countsRaw === 'object'
            ? {
                  assets: Number((countsRaw as { assets?: unknown }).assets ?? 0),
                  tags: Number((countsRaw as { tags?: unknown }).tags ?? 0),
                  pixivLinks: Number((countsRaw as { pixivLinks?: unknown }).pixivLinks ?? 0),
              }
            : { assets: 0, tags: 0, pixivLinks: 0 }
    return {
        revision: Number.isInteger(revision) && revision > 0 ? revision : 0,
        snapshot: meta.get('snapshot_file') ?? null,
        snapshotSha256: meta.get('snapshot_sha256') ?? null,
        snapshotDevice: meta.get('snapshot_device') ?? null,
        includedSegments,
        counts,
        maxAssetSeq: Number.isInteger(maxAssetSeq) && maxAssetSeq > 0 ? maxAssetSeq : 0,
    }
}

/**
 * 写入快照指针。
 *
 * @param dataDir 相册数据目录
 * @param snapshot 快照信息
 * @returns 无
 */
export function writeAlbumSnapshotMeta(
    dataDir: string,
    snapshot: {
        readonly revision: number
        readonly snapshot: string
        readonly snapshotSha256: string
        readonly device: string
    },
): void {
    withIndex(dataDir, (db) => {
        db.exec('BEGIN IMMEDIATE')
        try {
            const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
            put.run('snapshot_revision', String(snapshot.revision))
            put.run('snapshot_file', snapshot.snapshot)
            put.run('snapshot_sha256', snapshot.snapshotSha256)
            put.run('snapshot_device', snapshot.device)
            db.exec('COMMIT')
        } catch (error) {
            db.exec('ROLLBACK')
            throw error
        }
    })
}

/**
 * 写入计数、最大序号与已合并段。
 *
 * @param dataDir 相册数据目录
 * @param state 待写入字段
 * @returns 无
 */
export function writeAlbumSyncMeta(
    dataDir: string,
    state: {
        readonly includedSegments: readonly SyncIncludedSegment[]
        readonly counts: { assets: number; tags: number; pixivLinks: number }
        readonly maxAssetSeq: number
    },
): void {
    withIndex(dataDir, (db) => {
        db.exec('BEGIN IMMEDIATE')
        try {
            const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
            put.run('included_segments', JSON.stringify(state.includedSegments))
            put.run('counts', JSON.stringify(state.counts))
            put.run('max_asset_seq', String(state.maxAssetSeq))
            db.exec('COMMIT')
        } catch (error) {
            db.exec('ROLLBACK')
            throw error
        }
    })
}

/**
 * 写入任意 meta 键值。
 *
 * @param dataDir 相册数据目录
 * @param key 键
 * @param value 值
 * @returns 无
 */
export function putAlbumMeta(dataDir: string, key: string, value: string): void {
    writeMeta(dataDir, key, value)
}

/**
 * 读取任意 meta 键值。
 *
 * @param dataDir 相册数据目录
 * @param key 键
 * @returns 值；不存在时为 null
 */
export function getAlbumMeta(dataDir: string, key: string): string | null {
    return readMeta(dataDir, key) ?? null
}

/**
 * 兼容命名：相册状态（原 `readAlbumSyncState`）。
 *
 * @param dataDir 相册数据目录
 * @returns 相册状态
 */
export function readAlbumSyncState(dataDir: string): AlbumState {
    return readAlbumState(dataDir)
}
