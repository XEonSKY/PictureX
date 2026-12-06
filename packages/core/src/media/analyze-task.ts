import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { AppDatabase } from '../database'
import type { ComputePool } from '../jobs/compute-pool'
import { isTerminalTaskStatus, type TaskCenter } from '../jobs/tasks'
import type { AnalyzeAssetResult } from './analyze'
import { saveLqip } from './lqip'
import { flushAlbumThumbIndex, putAlbumThumb } from './thumbs/album-pack'
import { putThumb } from './thumbs/cache'
import { ensureThumbPackIndex } from './thumbs/integrity'

/** 相册携带缩略图是否已告警，保证写入失败只提示一次，避免整册刷屏。 */
let albumPackWarned = false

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
    readonly pool: ComputePool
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
                SELECT 1 FROM thumb_cache t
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
                `SELECT seq, storage_key, kind, width, height FROM assets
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
                `SELECT seq, storage_key, kind, width, height FROM assets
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

/**
 * 记录一次相册携带缩略图写入失败。
 *
 * 相册根可能位于只读介质、网络盘或已被移走，写入失败不影响导入与分析结果，
 * 因此只降级为警告；进程内仅提示一次，避免整册导入时日志被刷屏。
 *
 * @param logger 日志实现
 * @param error 失败原因
 * @returns 无
 */
function warnAlbumPackOnce(logger: AnalyzeAssetsOptions['logger'], error: unknown): void {
    if (albumPackWarned) {
        return
    }
    albumPackWarned = true
    const detail = error instanceof Error ? error.message : '写入相册缩略图失败'
    if (logger) {
        logger.warn('写入相册携带缩略图失败', detail)
        return
    }
    console.warn(`[media] 写入相册携带缩略图失败：${detail}`)
}

/**
 * 解析相册的缩略图随包写入根目录。
 *
 * 关联相册的用户目录里只允许有媒体文件，因此不写 `thumbs/tiny.pack`；
 * 相册根缺失或为空时同样跳过。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册根目录；不应写入相册包时为 null
 */
export function resolveAlbumThumbRoot(database: AppDatabase, albumId: string): string | null {
    const row = database.prepare('SELECT root_path, kind FROM albums WHERE id = ?').get(albumId) as
        { root_path: string; kind: string } | undefined
    if (!row || row.root_path.trim() === '' || row.kind === 'linked') {
        return null
    }
    return row.root_path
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
    /** 相册根目录；未知时为 null，跳过相册携带 */
    readonly albumRoot: string | null
    /** 日志实现，仅用于记录相册携带缩略图的一次性写入失败 */
    readonly logger?: AnalyzeAssetsOptions['logger']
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
    const { database, albumId, seq, result, albumRoot } = options
    if (result.thumb || result.thumbSmall) {
        let fingerprint: string
        try {
            const stats = await stat(options.path)
            fingerprint = `${String(stats.size)}-${String(Math.trunc(stats.mtimeMs))}`
        } catch {
            fingerprint = ''
        }
        if (result.thumb) {
            putThumb({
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
            putThumb({
                database,
                cacheRoot: options.cacheRoot,
                albumId,
                assetSeq: seq,
                size: 64,
                data: small,
                fingerprint,
            })
            if (albumRoot) {
                try {
                    putAlbumThumb({
                        albumRoot,
                        seq,
                        data: small,
                        fingerprint,
                    })
                } catch (error) {
                    warnAlbumPackOnce(options.logger, error)
                }
            }
        }
    }
    if (result.phash) {
        database
            .prepare('UPDATE assets SET phash = ? WHERE album_id = ? AND seq = ?')
            .run(result.phash, albumId, seq)
    }
    if (result.width > 0 && result.height > 0) {
        database
            .prepare('UPDATE assets SET width = ?, height = ? WHERE album_id = ? AND seq = ?')
            .run(result.width, result.height, albumId, seq)
    }
    if (result.lqip) {
        saveLqip(database, albumId, seq, result.lqip)
    }
}

/**
 * 后台分析资产：在独立线程生成缩略图、pHash 与 LQIP。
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
    const isCancelled = (): boolean =>
        options.signal?.aborted === true ||
        (options.taskId ? options.taskCenter?.isCancelled(options.taskId) === true : false)
    const ended = (): boolean => {
        if (!options.taskId) {
            return false
        }
        const task = options.taskCenter?.get(options.taskId)
        return task ? isTerminalTaskStatus(task.status) : false
    }
    if (total === 0) {
        return { analyzed: 0, failed: 0, cancelled: false }
    }
    // 相册根按任务解析一次并传给每条资产，避免每张图重复查 albums 表。
    // 关联相册的用户目录里只允许有媒体文件：不写 thumbs/tiny.pack，缩略图只进本地缓存。
    const albumRoot = resolveAlbumThumbRoot(options.database, options.albumId)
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
            // 散装媒体的存储键是绝对路径，resolve 会直接采用它。
            const path = resolve(options.mediaRoot, row.storage_key)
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
                await persistAssetAnalysis({
                    database: options.database,
                    cacheRoot: options.cacheRoot,
                    albumId: options.albumId,
                    seq: row.seq,
                    path,
                    result,
                    albumRoot,
                    ...(options.logger ? { logger: options.logger } : {}),
                })
                analyzed += 1
            } catch {
                // 取消或终态竞态导致的失败不计入失败数，统一按取消收尾。
                if (isCancelled() || ended()) {
                    stopped = true
                    cancelled = true
                    return
                }
                failed += 1
            }
            if (reportProgress && options.taskId) {
                options.taskCenter?.progress(options.taskId, analyzed + failed, total)
            }
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(options.pool.concurrency, total) }, () => worker()),
    )
    if (albumRoot) {
        // 相册索引是批量合并写入的，任务收尾（含取消）时补一次刷盘。
        try {
            flushAlbumThumbIndex(albumRoot)
        } catch (error) {
            warnAlbumPackOnce(options.logger, error)
        }
    }
    if (isCancelled() || ended()) {
        cancelled = true
    }
    return { analyzed, failed, cancelled }
}
