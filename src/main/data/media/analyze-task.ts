import { stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { isLooseAlbum } from '../album/loose'
import { getAlbumRecord } from '../album/registry'
import { openAlbumStore } from '../album/album-store'
import { openThumbsCacheDatabase } from '../database/thumbs'
import { resolveAlbumAssetPath } from '../util'
import type { AppDatabase } from '../database'
import type { ComputePoolLike } from '../jobs/compute-pool'
import type { TaskCenter } from '../jobs/tasks'
import { coreLogger } from '../util/logger'
import type { AnalyzeAssetResult } from './analyze'
import {
    clearThumbsForAsset,
    putThumb,
    putThumbBatch,
    type PutThumbBatchItem,
} from './thumbs/cache'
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
    readonly albumId: number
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

/**
 * 待分析资产的判定条件。
 *
 * 缺少 256 档缩略图即视为未分析；图片另需 pHash，避免缩略图写完就被中断的资产
 * 永远拿不到哈希。视频没有 pHash，只看缩略图。
 */
/**
 * 统计相册内待分析资产数量。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 待分析数量
 */
export function countPendingAnalysis(
    database: AppDatabase,
    albumId: number,
    cacheRoot = '',
): number {
    const albumRecord = getAlbumRecord(database, albumId)
    if (albumRecord?.type === 'normal' && !existsSync(albumRecord.path)) {
        return 0
    }
    const root = cacheRoot === '' ? dirname(database.path) : cacheRoot
    const thumbs = openThumbsCacheDatabase(root)
    const readyTiers = new Map<number, Set<number>>()
    const thumbRows = thumbs
        .prepare(
            "SELECT asset_seq, size FROM thumbs WHERE album_id = ? AND state = 'ready' AND size IN (64, 256)",
        )
        .all(albumId) as { asset_seq: number; size: number }[]
    for (const row of thumbRows) {
        const seq = Number(row.asset_seq)
        const sizes = readyTiers.get(seq) ?? new Set<number>()
        sizes.add(Number(row.size))
        readyTiers.set(seq, sizes)
    }
    const store = openAlbumStore(database, albumId)
    const isLinkAlbum = store.type === 'link'
    const files = store
        .prepare(
            `SELECT f.file_id, f.kind, e.phash AS phash
             FROM album_files f
             LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id
             WHERE f.deleted_at IS NULL${isLinkAlbum ? ' AND f.album_id = ?' : ''}`,
        )
        .all(...(isLinkAlbum ? [albumId] : [])) as {
        file_id: number
        kind: string
        phash: string | null
    }[]
    let pending = 0
    for (const file of files) {
        const seq = Number(file.file_id)
        const sizes = readyTiers.get(seq)
        const hasThumbnails = sizes?.has(256) === true && sizes?.has(64) === true
        if (
            !hasThumbnails ||
            (file.kind !== 'video' && (file.phash === null || file.phash === ''))
        ) {
            pending += 1
        }
    }
    return pending
}

/**
 * 分块读取待分析资产。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 资产序号；省略表示整册待分析资产
 * @returns 资产行
 */
function loadRows(
    database: AppDatabase,
    albumId: number,
    seqs?: readonly number[],
    cacheRoot = '',
): AnalyzeRow[] {
    if (seqs && seqs.length === 0) {
        return []
    }
    const albumRecord = getAlbumRecord(database, albumId)
    if (albumRecord?.type === 'normal' && !existsSync(albumRecord.path)) {
        return []
    }
    const wanted = seqs === undefined ? null : new Set(seqs)
    const root = cacheRoot === '' ? dirname(database.path) : cacheRoot
    const thumbs = openThumbsCacheDatabase(root)
    const readyTiers = new Map<number, Set<number>>()
    const thumbRows = thumbs
        .prepare(
            "SELECT asset_seq, size FROM thumbs WHERE album_id = ? AND state = 'ready' AND size IN (64, 256)",
        )
        .all(albumId) as { asset_seq: number; size: number }[]
    for (const row of thumbRows) {
        const seq = Number(row.asset_seq)
        const sizes = readyTiers.get(seq) ?? new Set<number>()
        sizes.add(Number(row.size))
        readyTiers.set(seq, sizes)
    }
    const store = openAlbumStore(database, albumId)
    // 只取判定待分析所需的列：整册 listFiles 要构造并排序几十万个完整资产对象，
    // 同步占住主进程事件循环近一秒，任务启动与点击「开始分析」都会卡住窗口。
    const isLinkAlbum = store.type === 'link'
    const selectColumns = `SELECT f.file_id, f.storage_key, f.kind, COALESCE(e.width, 0) AS width,
            COALESCE(e.height, 0) AS height, e.phash AS phash
     FROM album_files f
     LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id`
    let files: {
        file_id: number
        storage_key: string
        kind: string
        width: number
        height: number
        phash: string | null
    }[] = []
    if (wanted === null) {
        files = store
            .prepare(
                `${selectColumns}
                 WHERE f.deleted_at IS NULL${isLinkAlbum ? ' AND f.album_id = ?' : ''}
                 ORDER BY f.file_id ASC`,
            )
            .all(...(isLinkAlbum ? [albumId] : [])) as typeof files
    } else {
        // 按序号批处理时只查这一批，避免每次分析调用都把整册资产重读一遍（流式导入下是 O(N²)）。
        const ids = [...wanted]
        const chunkSize = 500
        for (let start = 0; start < ids.length; start += chunkSize) {
            const chunk = ids.slice(start, start + chunkSize)
            const placeholders = chunk.map(() => '?').join(', ')
            const rows = store
                .prepare(
                    `${selectColumns}
                     WHERE f.deleted_at IS NULL${isLinkAlbum ? ' AND f.album_id = ?' : ''}
                       AND f.file_id IN (${placeholders})
                     ORDER BY f.file_id ASC`,
                )
                .all(...(isLinkAlbum ? [albumId] : []), ...chunk) as typeof files
            files.push(...rows)
        }
        files.sort((left, right) => Number(left.file_id) - Number(right.file_id))
    }
    return files
        .filter((file) => {
            const sizes = readyTiers.get(Number(file.file_id))
            const hasThumbnails = sizes?.has(256) === true && sizes?.has(64) === true
            return (
                !hasThumbnails ||
                (file.kind !== 'video' && (file.phash === null || file.phash === ''))
            )
        })
        .map((file) => {
            const seq = Number(file.file_id)
            return {
                seq,
                seq_hex: seq.toString(16).padStart(8, '0'),
                storage_key: String(file.storage_key),
                kind: file.kind === 'video' ? 'video' : 'image',
                width: Number(file.width ?? 0),
                height: Number(file.height ?? 0),
            }
        })
}

/** 分析结果落库参数。 */
export interface PersistAssetAnalysisOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 缩略图缓存根目录 */
    readonly cacheRoot: string
    /** 相册 ID */
    readonly albumId: number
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
    const patch: { phash?: string | null; width?: number; height?: number } = {}
    if (result.phash !== undefined) {
        patch.phash = result.phash
    }
    if (result.width > 0 && result.height > 0) {
        patch.width = result.width
        patch.height = result.height
    }
    if (Object.keys(patch).length > 0) {
        openAlbumStore(database, albumId).updateFileExt(seq, patch)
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
    readonly albumId: number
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
            await putThumbBatch({ cacheRoot, albumId, size: tier.size, items })
        } catch {
            for (const item of items) {
                try {
                    await putThumb({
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
    for (const seq of failedSeqs) {
        clearThumbsForAsset(cacheRoot, albumId, seq)
    }
    const metadataUpdates = ready.filter((entry) => {
        const { result } = entry
        return result.phash !== undefined || (result.width > 0 && result.height > 0)
    })
    if (metadataUpdates.length > 0) {
        const store = openAlbumStore(database, albumId)
        store.transaction(() => {
            for (const entry of metadataUpdates) {
                const { result } = entry
                const patch: { phash?: string | null; width?: number; height?: number } = {}
                if (result.phash !== undefined) {
                    patch.phash = result.phash
                }
                if (result.width > 0 && result.height > 0) {
                    patch.width = result.width
                    patch.height = result.height
                }
                store.updateFileExt(entry.seq, patch)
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
    await ensureThumbPackIndex(options.cacheRoot, 256)
    const rows = loadRows(options.database, options.albumId, options.seqs, options.cacheRoot)
    const total = rows.length
    // 散装相册存储键是绝对路径、相册包是相对键；按形态做越界校验（ENG-07）。
    const albumRow = getAlbumRecord(options.database, options.albumId)
    const loose = albumRow !== undefined && isLooseAlbum(albumRow.type, albumRow.path)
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
            const path = resolveAlbumAssetPath(options.mediaRoot, row.storage_key, loose)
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
                // 图片必须有 256/64 两档缩略图与 pHash；视频没有 pHash，但两档缩略图必须齐全。
                // 任一必需产物缺失都计为失败且不落半套结果，避免“任务成功但永远待分析”。
                if (
                    result.thumb === null ||
                    result.thumbSmall === null ||
                    (row.kind !== 'video' && (result.phash === null || result.phash === ''))
                ) {
                    failed += 1
                    if (reportProgress && options.taskId) {
                        options.taskCenter?.progress(options.taskId, analyzed + failed, total)
                    }
                    continue
                }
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
