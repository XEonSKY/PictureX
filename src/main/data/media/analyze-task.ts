import { stat } from 'node:fs/promises'
import { isLooseAlbum } from '../album/loose'
import { resolveAlbumAssetPath } from '../util'
import type { AppDatabase } from '../database'
import type { ComputePoolLike } from '../jobs/compute-pool'
import type { TaskCenter } from '../jobs/tasks'
import { coreLogger } from '../util/logger'
import type { AnalyzeAssetResult } from './analyze'
import { putThumb, putThumbBatch, type PutThumbBatchItem } from './thumbs/cache'
import { ensureThumbPackIndex } from './thumbs/integrity'

/** 资产分析任务参数。 */
export interface AnalyzeAssetsOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 缩略图缓存根目录 */
    readonly cacheRoot: string
    /** 相册媒体根绝对路径 */
    readonly mediaRoot: string
    /** 相册 ID */
    readonly albumId: string
    /** 待分析资产序号；省略时处理该相册全部待分析资产 */
    readonly seqs?: readonly number[]
    /** 计算线程池 */
    readonly pool: ComputePoolLike
    /** 任务中心 */
    readonly taskCenter?: TaskCenter
    /** 任务 ID */
    readonly taskId?: string
    /** 取消信号 */
    readonly signal?: AbortSignal
    /**
     * 是否自行上报任务进度，默认 true。
     *
     * 流式并行（导入同时分析）时由调用方按批次汇总进度，置为 false 后本函数不再写进度，
     * 但仍然响应暂停与取消信号。
     */
    readonly reportProgress?: boolean
    /** 日志实现，仅用于记录相册携带缩略图的一次性写入失败 */
    readonly logger?: { warn: (message: string, meta?: unknown) => void }
}

/** 分析汇总。 */
export interface AnalyzeAssetsSummary {
    /** 成功分析数量 */
    readonly analyzed: number
    /** 失败数量 */
    readonly failed: number
    /** 是否被取消 */
    readonly cancelled: boolean
}

/** 待分析资产行。 */
interface AnalyzeRow {
    readonly seq: number
    readonly seq_hex: string
    readonly storage_key: string
    readonly kind: string
    readonly width: number
    readonly height: number
}

/** 单次 IN 查询的最大序号数。 */
const seqChunkSize = 500

/**
 * 待分析资产的判定条件。
 *
 * 缺少 256 档缩略图即视为未分析；图片另需 pHash，避免缩略图写完就被中断的资产
 * 永远拿不到哈希。视频没有 pHash，只看缩略图。
 */
const pendingCondition = `(
            NOT EXISTS (
                SELECT 1 FROM thumbs.thumb_index t
                WHERE t.album_id = assets.album_id AND t.asset_seq = assets.seq
                  AND t.size = 256 AND t.state = 'ready'
            )
            OR (assets.kind = 'image' AND assets.phash IS NULL)
        )`

/**
 * 统计相册内待分析资产数量。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 待分析数量
 */
export function countPendingAnalysis(database: AppDatabase, albumId: string): number {
    const row = database
        .prepare(
            `SELECT COUNT(*) AS total FROM assets
             WHERE album_id = ? AND deleted_at IS NULL AND ${pendingCondition}`,
        )
        .get(albumId) as { total: number } | undefined
    return row?.total ?? 0
}

/**
 * 分块读取待分析资产。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 资产序号；省略表示整册待分析资产
 * @returns 资产行
 */
function loadRows(database: AppDatabase, albumId: string, seqs?: readonly number[]): AnalyzeRow[] {
    if (seqs && seqs.length === 0) {
        return []
    }
    if (!seqs) {
        return database
            .prepare(
                `SELECT seq, seq_hex, storage_key, kind, width, height FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND ${pendingCondition}
                 ORDER BY seq`,
            )
            .all(albumId) as unknown as AnalyzeRow[]
    }
    const rows: AnalyzeRow[] = []
    for (let start = 0; start < seqs.length; start += seqChunkSize) {
        const chunk = seqs.slice(start, start + seqChunkSize)
        if (chunk.length === 0) {
            continue
        }
        const placeholders = chunk.map(() => '?').join(', ')
        const result = database
            .prepare(
                `SELECT seq, seq_hex, storage_key, kind, width, height FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})
                   AND ${pendingCondition}
                 ORDER BY seq`,
            )
            .all(albumId, ...chunk) as unknown as AnalyzeRow[]
        rows.push(...result)
    }
    rows.sort((left, right) => left.seq - right.seq)
    return rows
}

/** 分析结果落库参数。 */
export interface PersistAssetAnalysisOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 缩略图缓存根目录 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 媒体绝对路径 */
    readonly path: string
    /** 分析结果 */
    readonly result: AnalyzeAssetResult
}

/**
 * 把分析结果写回数据库与缩略图缓存。
 *
 * 64 档除写入本地缓存外，还会 best-effort 复制进相册根，使相册目录拷到
 * 另一台设备或本地缓存被清空后仍能立刻显示小图；相册写入失败只告警一次，
 * 不改变任务结果。导入后处理、覆盖保存与另存相册共用这一条落库路径。
 *
 * @param options 落库参数
 * @returns 无
 */
export async function persistAssetAnalysis(options: PersistAssetAnalysisOptions): Promise<void> {
    const { database, albumId, seq, result } = options
    if (result.thumb || result.thumbSmall) {
        let fingerprint: string
        try {
            const stats = await stat(options.path)
            fingerprint = `${String(stats.size)}-${String(Math.trunc(stats.mtimeMs))}`
        } catch {
            fingerprint = ''
        }
        if (result.thumb) {
            await putThumb({
                database,
                cacheRoot: options.cacheRoot,
                albumId,
                assetSeq: seq,
                size: 256,
                data: Buffer.from(result.thumb),
                fingerprint,
            })
        }
        if (result.thumbSmall) {
            const small = Buffer.from(result.thumbSmall)
            await putThumb({
                database,
                cacheRoot: options.cacheRoot,
                albumId,
                assetSeq: seq,
                size: 64,
                data: small,
                fingerprint,
            })
        }
    }
    // phash 与尺寸合并为一条 UPDATE：一次行锁、一次 WAL 提交，避免两条语句间状态可见。
    const hasPhash = result.phash !== undefined
    const hasSize = result.width > 0 && result.height > 0
    if (hasPhash || hasSize) {
        database
            .prepare(
                `UPDATE assets SET
                     phash = COALESCE(?, phash),
                     width = COALESCE(?, width),
                     height = COALESCE(?, height)
                 WHERE album_id = ? AND seq = ?`,
            )
            .run(
                hasPhash ? (result.phash ?? null) : null,
                hasSize ? result.width : null,
                hasSize ? result.height : null,
                albumId,
                seq,
            )
    }
}

/** 跨资产批量落盘的批次大小：攒满一批再追加 pack、写索引与提交元数据。 */
const analysisPersistBatchSize = 32

/** 一条待落盘的分析结果。 */
interface PendingAnalysisEntry {
    /** 资产序号 */
    readonly seq: number
    /** 媒体绝对路径，用于计算缩略图指纹 */
    readonly path: string
    /** 分析结果 */
    readonly result: AnalyzeAssetResult
}

/** 批量落盘参数。 */
interface PersistAnalysisBatchOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 缩略图缓存根目录 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: string
    /** 待落盘条目 */
    readonly entries: readonly PendingAnalysisEntry[]
}

/**
 * 批量落盘分析结果：同档缩略图一次 pack 追加 + 一次索引事务，元数据一次事务。
 *
 * 单个档位批量写入失败时回退为逐条写入，避免一张坏图拖累整批；仍失败的条目计入
 * 失败且不更新元数据。成功与失败按条目精确统计，供上层累计进度与最终汇总。
 *
 * @param options 批量落盘参数
 * @returns 成功与失败条数
 */
async function persistAnalysisBatch(
    options: PersistAnalysisBatchOptions,
): Promise<{ analyzed: number; failed: number }> {
    const { database, cacheRoot, albumId, entries } = options
    const failedSeqs = new Set<number>()
    const fingerprints = await Promise.all(
        entries.map(async (entry) => {
            if (!entry.result.thumb && !entry.result.thumbSmall) {
                return ''
            }
            try {
                const stats = await stat(entry.path)
                return `${String(stats.size)}-${String(Math.trunc(stats.mtimeMs))}`
            } catch {
                return ''
            }
        }),
    )
    const tiers: readonly {
        size: 256 | 64
        dataOf: (result: AnalyzeAssetResult) => Uint8Array | null
    }[] = [
        { size: 256, dataOf: (result) => result.thumb },
        { size: 64, dataOf: (result) => result.thumbSmall },
    ]
    for (const tier of tiers) {
        const items: PutThumbBatchItem[] = []
        for (let index = 0; index < entries.length; index += 1) {
            const entry = entries[index] as PendingAnalysisEntry
            const data = tier.dataOf(entry.result)
            if (!data) {
                continue
            }
            items.push({
                assetSeq: entry.seq,
                data: Buffer.from(data),
                fingerprint: fingerprints[index] ?? '',
            })
        }
        if (items.length === 0) {
            continue
        }
        try {
            await putThumbBatch({ database, cacheRoot, albumId, size: tier.size, items })
        } catch {
            for (const item of items) {
                try {
                    await putThumb({
                        database,
                        cacheRoot,
                        albumId,
                        assetSeq: item.assetSeq,
                        size: tier.size,
                        data: item.data,
                        fingerprint: item.fingerprint,
                    })
                } catch {
                    failedSeqs.add(item.assetSeq)
                }
            }
        }
    }
    const ready = entries.filter((entry) => !failedSeqs.has(entry.seq))
    const metadataUpdates = ready.filter((entry) => {
        const { result } = entry
        return result.phash !== undefined || (result.width > 0 && result.height > 0)
    })
    if (metadataUpdates.length > 0) {
        const statement = database.prepare(
            `UPDATE assets SET
                 phash = COALESCE(?, phash),
                 width = COALESCE(?, width),
                 height = COALESCE(?, height)
             WHERE album_id = ? AND seq = ?`,
        )
        database.transaction(() => {
            for (const entry of metadataUpdates) {
                const { result } = entry
                const hasPhash = result.phash !== undefined
                const hasSize = result.width > 0 && result.height > 0
                statement.run(
                    hasPhash ? (result.phash ?? null) : null,
                    hasSize ? result.width : null,
                    hasSize ? result.height : null,
                    albumId,
                    entry.seq,
                )
            }
        })
    }
    return { analyzed: entries.length - failedSeqs.size, failed: failedSeqs.size }
}

/**
 * 后台分析资产：在独立线程生成缩略图与 pHash。
 *
 * 支持暂停与取消；单条失败不影响后续资产。任务已进入终态时不再计为失败，
 * 避免取消竞态触发二次收尾。
 *
 * @param options 分析参数
 * @returns 分析汇总
 */
export async function analyzeAssets(options: AnalyzeAssetsOptions): Promise<AnalyzeAssetsSummary> {
    // 缩略图索引可能指向已被清理或写坏的 pack：先校验并把失效行打回 pending，
    // 否则「已分析」的判定会让这些资产永远不再重新生成缩略图。
    ensureThumbPackIndex(options.database, options.cacheRoot, 256)
    const rows = loadRows(options.database, options.albumId, options.seqs)
    const total = rows.length
    // 散装相册存储键是绝对路径、相册包是相对键；按形态做越界校验（ENG-07）。
    const albumRow = options.database
        .prepare('SELECT kind, root_path FROM albums WHERE id = ?')
        .get(options.albumId) as { kind: string; root_path: string } | undefined
    const loose = albumRow !== undefined && isLooseAlbum(albumRow.kind, albumRow.root_path)
    const isCancelled = (): boolean =>
        options.signal?.aborted === true ||
        (options.taskId ? options.taskCenter?.isCancelled(options.taskId) === true : false)
    const ended = (): boolean =>
        options.taskId ? options.taskCenter?.isTerminal(options.taskId) === true : false
    if (total === 0) {
        return { analyzed: 0, failed: 0, cancelled: false }
    }
    // 流式模式下进度与总数由调用方汇总，这里只保留暂停与取消检查。
    const reportProgress = options.reportProgress !== false
    if (reportProgress && options.taskId) {
        options.taskCenter?.progress(options.taskId, 0, total)
    }

    let cursor = 0
    let analyzed = 0
    let failed = 0
    let cancelled = false
    let stopped = false
    /** 已分析但尚未落盘的结果；攒满一批或收尾（含取消）时统一落盘。 */
    const pending: PendingAnalysisEntry[] = []

    /**
     * 把当前待落盘结果整批写出并累计进度。
     *
     * 批量写入失败时整批计为失败，不向外抛出，避免打断其它并发槽位。
     *
     * @returns 无
     */
    const flushPending = async (): Promise<void> => {
        if (pending.length === 0) {
            return
        }
        const entries = pending.splice(0, pending.length)
        try {
            const outcome = await persistAnalysisBatch({
                database: options.database,
                cacheRoot: options.cacheRoot,
                albumId: options.albumId,
                entries,
            })
            analyzed += outcome.analyzed
            failed += outcome.failed
        } catch (error) {
            failed += entries.length
            coreLogger.warn('Analysis result batch write failed', {
                albumId: options.albumId,
                count: entries.length,
                message: error instanceof Error ? error.message : String(error),
            })
        }
        if (reportProgress && options.taskId) {
            options.taskCenter?.progress(options.taskId, analyzed + failed, total)
        }
    }

    /**
     * 单个并发槽位的分析循环。
     *
     * @returns 无
     */
    const worker = async (): Promise<void> => {
        while (!stopped) {
            if (isCancelled() || ended()) {
                stopped = true
                cancelled = true
                return
            }
            try {
                await options.taskCenter?.waitIfPaused(options.taskId ?? '', options.signal)
            } catch {
                stopped = true
                cancelled = true
                return
            }
            const index = cursor
            cursor += 1
            const row = rows[index]
            if (!row) {
                return
            }
            // 散装媒体用绝对存储键、相册包用相对键；统一经 resolveAlbumAssetPath 防越界（ENG-07）。
            const path = resolveAlbumAssetPath(
                options.mediaRoot,
                row.storage_key,
                loose,
                row.seq_hex,
            )
            try {
                const result = await options.pool.run<AnalyzeAssetResult>(
                    {
                        kind: 'analyze',
                        payload: {
                            path,
                            kind: row.kind === 'video' ? 'video' : 'image',
                            width: row.width,
                            height: row.height,
                        },
                    },
                    // 取消后不仅停止循环，也让排队中的分析任务立即退出队列。
                    options.signal,
                )
                // 分析结果先入批：跨资产攒满一批再写 pack 与索引，减少每张一次的追加与提交。
                pending.push({ seq: row.seq, path, result })
                if (pending.length >= analysisPersistBatchSize) {
                    await flushPending()
                }
            } catch {
                // 取消或终态竞态导致的失败不计入失败数，统一按取消收尾。
                if (isCancelled() || ended()) {
                    stopped = true
                    cancelled = true
                    return
                }
                failed += 1
                if (reportProgress && options.taskId) {
                    options.taskCenter?.progress(options.taskId, analyzed + failed, total)
                }
            }
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(options.pool.concurrency, total) }, () => worker()),
    )
    // 收尾冲刷：普通结束写入不足一批的尾批；取消时已完成的在途结果同样保留（与原逐条落盘语义一致）。
    await flushPending()
    if (isCancelled() || ended()) {
        cancelled = true
    }
    return { analyzed, failed, cancelled }
}
