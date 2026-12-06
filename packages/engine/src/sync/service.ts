import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
    AppError,
    clearSyncConflictsRoute,
    compactSyncRoute,
    getSyncStatusRoute,
    listSyncConflictsRoute,
    runSyncRoute,
    type Router,
    type SyncCompact,
    type SyncConflict,
    type SyncRun,
    type SyncStatus,
} from '@picturex/contracts'
import { openAlbumPackage } from '@picturex/core/album'
import type { AppDatabase } from '@picturex/core/db'
import { on } from '@picturex/core/hooks'
import { formatSeq } from '@picturex/core/id'
import { compactAlbum } from './compaction'
import { createHlcClock, decodeHlc, encodeHlc, type Hlc, type HlcClock } from './hlc'
import {
    appendJournalRecords,
    readJournal,
    readJournalSince,
    type JournalCheckpoint,
    type JournalRecordInput,
} from './journal'
import { applyJournalRecords, assetFieldRecord, assetTagRecord } from './merge'
import { loadSnapshot, verifySnapshot } from './snapshot'

/** 同步服务所需的最小日志接口。 */
export interface SyncLogger {
    /**
     * 记录常规信息。
     *
     * @param message 文案
     * @param meta 附加信息
     * @returns 无
     */
    info(message: string, meta?: unknown): void
    /**
     * 记录警告；日志失败不能影响用户操作。
     *
     * @param message 文案
     * @param meta 附加信息
     * @returns 无
     */
    warn(message: string, meta?: unknown): void
}

/** 同步服务参数。 */
export interface SyncServiceOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 本机 ID，8 位十六进制 */
    readonly deviceId: string
    /** 日志 */
    readonly logger: SyncLogger
    /** 可注入的物理时钟，便于测试 */
    readonly now?: () => number
}

/** 相册根与形态。 */
interface AlbumRootRow {
    readonly root_path: string
    readonly kind: string
}

/** 冲突行。 */
interface ConflictRow {
    readonly id: string
    readonly entity: string
    readonly key: string
    readonly local_json: string | null
    readonly remote_json: string | null
    readonly created_at: number
}

/**
 * 多设备同步服务。
 *
 * 传输层就是相册目录本身：每台设备只写自己的 `.px/metadata/journal/<deviceId>/` 日志段，
 * 共享盘或同步网盘把段文件带到其他设备后，由本服务合并进本地 `app.db`。
 * 只有 `kind = 'owned'` 的相册参与同步；关联相册不写源目录，也就不参与。
 */
export class SyncService {
    private readonly database: AppDatabase
    private readonly deviceId: string
    private readonly logger: SyncLogger
    private readonly now: () => number
    private readonly clock: HlcClock
    private readonly disposers: (() => void)[] = []

    /**
     * 创建同步服务。
     *
     * @param options 数据库、设备与日志
     */
    constructor(options: SyncServiceOptions) {
        this.database = options.database
        this.deviceId = options.deviceId
        this.logger = options.logger
        this.now = options.now ?? Date.now
        this.clock = createHlcClock(this.deviceId, this.now)
    }

    /**
     * 启动服务：登记设备并订阅本地变更事件。
     *
     * @returns 无
     */
    start(): void {
        const now = this.now()
        this.database
            .prepare(
                `INSERT INTO devices (id, fingerprint, name, last_seen_at)
                 VALUES (?, NULL, NULL, ?)
                 ON CONFLICT (id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
            )
            .run(this.deviceId, now)
        this.disposers.push(
            on('asset.field', (event) => {
                this.append(event.albumId, [
                    assetFieldRecord(
                        event.albumId,
                        formatSeq(event.seq),
                        event.field,
                        event.value,
                        encodeHlc(this.clock.tick()),
                    ),
                ])
            }),
            on('asset.deleted', (event) => {
                this.append(event.albumId, [
                    {
                        hlc: encodeHlc(this.clock.tick()),
                        op: 'delete',
                        entity: 'asset',
                        key: [event.albumId, formatSeq(event.seq)],
                    },
                ])
            }),
            on('asset.restored', (event) => {
                this.append(event.albumId, [
                    {
                        hlc: encodeHlc(this.clock.tick()),
                        op: 'set',
                        entity: 'asset_restore',
                        key: [event.albumId, formatSeq(event.seq)],
                    },
                ])
            }),
            on('asset.tag', (event) => {
                this.append(event.albumId, this.tagRecords(event.albumId, event))
            }),
        )
    }

    /**
     * 停止服务：取消全部事件订阅。
     *
     * @returns 无
     */
    stop(): void {
        for (const dispose of this.disposers.splice(0)) {
            dispose()
        }
    }

    /**
     * 注册同步相关路由。
     *
     * @param router 路由器
     * @returns 无
     */
    registerRoutes(router: Router): void {
        router.get(getSyncStatusRoute, (ctx) => this.status(ctx.params.albumId))
        router.post(runSyncRoute, (ctx) => this.sync(ctx.params.albumId))
        router.post(compactSyncRoute, (ctx) => this.compact(ctx.params.albumId))
        router.get(listSyncConflictsRoute, (ctx) => ({ items: this.conflicts(ctx.params.albumId) }))
        router.delete(clearSyncConflictsRoute, (ctx) => ({
            removed: this.clearConflicts(ctx.params.albumId),
        }))
    }

    /**
     * 执行一次同步：必要时先载入快照，再合并其他设备的日志记录。
     *
     * @param albumId 相册 ID
     * @returns 合并结果
     * @throws {AppError} 相册不可同步或快照校验失败时抛出
     */
    sync(albumId: string): SyncRun {
        const root = this.requireRoot(albumId)
        const album = openAlbumPackage(root)
        this.bootstrapSnapshot(
            albumId,
            root,
            album.manifest.snapshot,
            album.manifest.snapshotSha256,
        )
        // 只解析游标之后新增或变化的段：日志增长不再让每次同步重排全部历史。
        const journal = readJournalSince(root, this.readCheckpoint(albumId))
        const remote = journal.records.filter((record) => record.hlc[2] !== this.deviceId)
        if (remote.length > 0) {
            let latest: Hlc | null = null
            for (const record of remote) {
                try {
                    const hlc = decodeHlc(record.hlc)
                    if (!latest || hlc.wall > latest.wall) {
                        latest = hlc
                    }
                } catch {
                    // 坏 HLC 由合并阶段统一计入 ignored，这里只影响时钟推进。
                }
            }
            if (latest) {
                this.clock.receive(latest)
            }
        }
        const result = applyJournalRecords(this.database, albumId, remote, { now: this.now() })
        this.writeCheckpoint(albumId, journal.checkpoint)
        this.database
            .prepare('UPDATE albums SET last_synced_at = ? WHERE id = ?')
            .run(this.now(), albumId)
        const devices = new Set(journal.listing.map((segment) => segment.device))
        return {
            albumId,
            deviceId: this.deviceId,
            applied: result.applied,
            skipped: result.skipped,
            conflicts: result.conflicts,
            ignored: result.ignored,
            devices: devices.size,
            revision: album.manifest.revision,
        }
    }

    /**
     * 读取同步状态。
     *
     * @param albumId 相册 ID
     * @returns 设备、冲突与日志段统计
     * @throws {AppError} 相册不可同步时抛出
     */
    status(albumId: string): SyncStatus {
        const root = this.requireRoot(albumId)
        const journal = readJournal(root)
        const counts = new Map<string, number>()
        for (const segment of journal.listing) {
            counts.set(segment.device, (counts.get(segment.device) ?? 0) + 1)
        }
        const row = this.database
            .prepare('SELECT last_synced_at FROM albums WHERE id = ?')
            .get(albumId) as { last_synced_at: number | null } | undefined
        const conflicts = this.database
            .prepare('SELECT COUNT(*) AS total FROM conflicts WHERE album_id = ?')
            .get(albumId) as { total: number }
        return {
            albumId,
            deviceId: this.deviceId,
            devices: [...counts].map(([id, segments]) => ({ id, segments })),
            conflicts: Number(conflicts.total),
            journalSegments: journal.listing.length,
            corruptedSegments: journal.corrupted.length,
            lastSyncedAt: row?.last_synced_at ?? null,
        }
    }

    /**
     * 读取合并冲突。
     *
     * @param albumId 相册 ID
     * @returns 最近 50 条冲突
     */
    conflicts(albumId: string): SyncConflict[] {
        const rows = this.database
            .prepare(
                `SELECT id, entity, key, local_json, remote_json, created_at
                 FROM conflicts WHERE album_id = ? ORDER BY created_at DESC LIMIT 50`,
            )
            .all(albumId) as unknown as ConflictRow[]
        return rows.map((row) => ({
            id: row.id,
            entity: row.entity,
            key: row.key,
            local: row.local_json,
            remote: row.remote_json,
            createdAt: row.created_at,
        }))
    }

    /**
     * 清除合并冲突。
     *
     * @param albumId 相册 ID
     * @returns 删除条数
     */
    clearConflicts(albumId: string): number {
        const result = this.database
            .prepare('DELETE FROM conflicts WHERE album_id = ?')
            .run(albumId)
        return Number(result.changes)
    }

    /**
     * 读取相册的同步游标；不存在或损坏时返回空游标。
     *
     * 游标只是性能加速：丢失后最坏退化为一轮全量重放，合并本身幂等。
     *
     * @param albumId 相册 ID
     * @returns 已处理段版本
     */
    private readCheckpoint(albumId: string): JournalCheckpoint {
        const row = this.database
            .prepare('SELECT value FROM kv WHERE key = ?')
            .get(`sync.checkpoint.${albumId}`) as { value: string } | undefined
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
     * 持久化同步游标。
     *
     * @param albumId 相册 ID
     * @param checkpoint 合并成功后应记录的段版本
     * @returns 无
     */
    private writeCheckpoint(albumId: string, checkpoint: JournalCheckpoint): void {
        this.database
            .prepare(
                `INSERT INTO kv (key, value) VALUES (?, ?)
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
            )
            .run(`sync.checkpoint.${albumId}`, JSON.stringify(checkpoint))
    }

    /**
     * 压缩相册：合并日志、生成快照并清理已并入的日志段。
     *
     * @param albumId 相册 ID
     * @returns 新修订号与清理的段数
     * @throws {AppError} 压缩租约被占用时抛出
     */
    compact(albumId: string): SyncCompact {
        const root = this.requireRoot(albumId)
        const result = compactAlbum({
            database: this.database,
            root,
            deviceId: this.deviceId,
            now: this.now(),
        })
        return {
            albumId,
            revision: result.revision,
            removedSegments: result.removedSegments.length,
        }
    }

    /**
     * 生成本地标签关联的日志记录：先写标签定义，再写关联，远端才能独立还原。
     *
     * @param albumId 相册 ID
     * @param event 关联事件
     * @returns 日志记录
     */
    private tagRecords(
        albumId: string,
        event: { seq: number; tagId: string; present: boolean },
    ): JournalRecordInput[] {
        const seqHex = formatSeq(event.seq)
        const records: JournalRecordInput[] = []
        const fields = this.tagFields(albumId, event.tagId)
        if (fields) {
            records.push({
                hlc: encodeHlc(this.clock.tick()),
                op: 'set',
                entity: 'tag',
                key: [albumId, event.tagId],
                fields,
            })
        }
        records.push(
            assetTagRecord(
                albumId,
                seqHex,
                event.tagId,
                event.present,
                encodeHlc(this.clock.tick()),
            ),
        )
        return records
    }

    /**
     * 读取标签定义字段；相册副本缺失时回退全局标签。
     *
     * @param albumId 相册 ID
     * @param tagId 标签 ID
     * @returns 定义字段；两处都没有返回 null
     */
    private tagFields(albumId: string, tagId: string): Record<string, unknown> | null {
        const albumRow = this.database
            .prepare(
                `SELECT name, display_name, color, origin FROM tags
                 WHERE album_id = ? AND id = ?`,
            )
            .get(albumId, tagId) as
            { name: string; display_name: string; color: string | null; origin: string } | undefined
        const row =
            albumRow ??
            (this.database
                .prepare('SELECT name, display_name, color, origin FROM global_tags WHERE id = ?')
                .get(tagId) as
                | { name: string; display_name: string; color: string | null; origin: string }
                | undefined)
        if (!row) {
            return null
        }
        return {
            name: row.name,
            displayName: row.display_name,
            color: row.color,
            origin: row.origin,
        }
    }

    /**
     * 本地索引为空且相册声明了快照时，先载入快照作为合并基线。
     *
     * @param albumId 相册 ID
     * @param root 相册根
     * @param snapshot 清单里的快照相对路径
     * @param sha256 清单里的快照摘要
     * @returns 无
     */
    private bootstrapSnapshot(
        albumId: string,
        root: string,
        snapshot: string | null,
        sha256: string | null,
    ): void {
        if (!snapshot) {
            return
        }
        const count = this.database
            .prepare('SELECT COUNT(*) AS total FROM assets WHERE album_id = ?')
            .get(albumId) as { total: number }
        if (Number(count.total) > 0) {
            return
        }
        const path = join(root, snapshot)
        if (!existsSync(path)) {
            return
        }
        if (sha256 && !verifySnapshot(path, sha256)) {
            throw new AppError('CONFLICT', '快照校验失败，已停止自动同步')
        }
        loadSnapshot(this.database, path, sha256 ?? undefined)
        this.logger.info('已从快照恢复相册索引', { albumId, snapshot })
    }

    /**
     * 把日志记录追加到本机段文件；失败只记日志，不能影响用户操作。
     *
     * @param albumId 相册 ID
     * @param records 日志记录
     * @returns 无
     */
    private append(albumId: string, records: JournalRecordInput[]): void {
        const root = this.ownedRoot(albumId)
        if (!root || !existsSync(root)) {
            return
        }
        try {
            appendJournalRecords(root, this.deviceId, records)
        } catch (error) {
            this.logger.warn('写入同步日志失败', {
                albumId,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    /**
     * 读取相册根，只接受本地相册。
     *
     * @param albumId 相册 ID
     * @returns 相册根；不可同步返回 null
     */
    private ownedRoot(albumId: string): string | null {
        const row = this.database
            .prepare('SELECT root_path, kind FROM albums WHERE id = ?')
            .get(albumId) as AlbumRootRow | undefined
        if (!row || row.kind !== 'owned' || row.root_path.length === 0) {
            return null
        }
        return row.root_path
    }

    /**
     * 读取相册根，不可同步时抛业务错误。
     *
     * @param albumId 相册 ID
     * @returns 相册根
     * @throws {AppError} 相册不存在、不是本地相册或目录不可用时抛出
     */
    private requireRoot(albumId: string): string {
        const root = this.ownedRoot(albumId)
        if (!root) {
            throw new AppError('BAD_REQUEST', '只有本地相册参与同步')
        }
        if (!existsSync(root)) {
            throw new AppError('CONFLICT', '相册目录不可用，无法同步')
        }
        return root
    }
}

/**
 * 创建同步服务。
 *
 * @param options 数据库、设备与日志
 * @returns 同步服务
 */
export function createSyncService(options: SyncServiceOptions): SyncService {
    return new SyncService(options)
}
