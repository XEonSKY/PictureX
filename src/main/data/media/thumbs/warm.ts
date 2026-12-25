import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { PurgeThumbnailsResult, WarmThumbnailsResult } from '../../../../renderer/contracts'
import { isLooseAlbum } from '../../album/loose'
import { resolveAlbumAssetPath } from '../../util'
import type { AppDatabase } from '../../database'
import { thumbsPrepare } from '../../database/thumbs'
import { loadSharp, renderThumbnail } from '../image'
import type { ComputePoolLike } from '../../jobs'
import { encodeProfileImage } from '../../../domain/pixiv/profile-pack'
import type { EncodedProfileImage, ProfileImageKind } from '../../../domain/pixiv/profile-pack'
import {
    markThumbState,
    putThumb,
    putThumbBatch,
    type PutThumbBatchItem,
    type ThumbSize,
} from './cache'
import { compactThumbPacks } from './gc'
import { ensureThumbPackIndex } from './integrity'
import { readThumbAt } from './read'
import { toUnixSeconds } from '../../util/time'

/** 单次预热最多处理的资产数量。 */
const warmLimit = 500

/** 失败行的冷却窗口：冷却期内不再重试，避免坏图每轮预热都白白解码一次。 */
const failedCooldownMs = 60_000

/** 每处理多少条（含失败与跳过）让出一次事件循环。 */
const warmYieldInterval = 8

/** 跨资产批量落盘的批次大小：攒满一批再追加 pack 与提交索引。 */
const warmPersistBatchSize = 16

/** 缩略图渲染的跨路径在途表：warm 与按需生成命中同一 `albumId:seq:size` 时共享一次解码。 */
const thumbRenderInflight = new Map<string, Promise<{ data: Buffer; fingerprint: string }>>()

/**
 * 按 `albumId:seq:size` 合并缩略图解码，预热与按需生成互不重复解码同一张图。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param size 档位
 * @param task 实际解码任务
 * @returns 解码结果
 */
export function renderThumbShared(
    albumId: string,
    seq: number,
    size: ThumbSize,
    task: () => Promise<{ data: Buffer; fingerprint: string }>,
): Promise<{ data: Buffer; fingerprint: string }> {
    const key = `${albumId}:${String(seq)}:${String(size)}`
    const existing = thumbRenderInflight.get(key)
    if (existing) {
        return existing
    }
    const pending = scheduleThumbRender(task).finally(() => {
        if (thumbRenderInflight.get(key) === pending) {
            thumbRenderInflight.delete(key)
        }
    })
    thumbRenderInflight.set(key, pending)
    return pending
}

/** 可选的缩略图编码计算池：配置后缩略图解码/编码在 worker 线程执行。 */
let thumbRenderPool: ComputePoolLike | null = null

/**
 * 注入缩略图编码计算池。
 *
 * @param pool 计算池；传 null 表示回退主线程内联
 * @returns 无
 */
export function configureThumbRenderPool(pool: ComputePoolLike | null): void {
    thumbRenderPool = pool
}

/**
 * 生成缩略图：优先提交到计算 worker，池不可用或测试内联时回退主线程渲染。
 *
 * @param filePath 源文件路径
 * @param size 目标档位
 * @param quality JPEG 质量
 * @returns 缩略图字节
 */
export async function renderThumbnailOffthread(
    filePath: string | Buffer,
    size: ThumbSize,
    quality = 75,
): Promise<Buffer> {
    if (!thumbRenderPool) {
        return renderThumbnail(filePath, size, quality)
    }
    try {
        const result =
            typeof filePath === 'string'
                ? await thumbRenderPool.run<{ data: Uint8Array }>({
                      kind: 'encode',
                      payload: { filePath, size, quality },
                  })
                : await thumbRenderPool.run<{ data: Uint8Array }>({
                      kind: 'encode-buffer',
                      payload: { input: new Uint8Array(filePath), size, quality },
                  })
        return Buffer.from(result.data)
    } catch {
        // worker 崩溃/不可用时回退主线程，保证缩略图与预热任务不丢。
        return renderThumbnail(filePath, size, quality)
    }
}

/**
 * 在编码 worker 内探测图片宽高；池不可用或异常时回退主线程 sharp。
 *
 * @param input 图片字节
 * @returns 宽高；无法解码时返回 0
 */
export async function probeImageMetadataOffthread(
    input: Buffer,
): Promise<{ width: number; height: number }> {
    if (!thumbRenderPool) {
        try {
            const sharp = await loadSharp()
            const metadata = await sharp(input).metadata()
            return { width: metadata.width ?? 0, height: metadata.height ?? 0 }
        } catch {
            return { width: 0, height: 0 }
        }
    }
    try {
        return await thumbRenderPool.run<{ width: number; height: number }>({
            kind: 'image-metadata',
            payload: { input: new Uint8Array(input) },
        })
    } catch {
        try {
            const sharp = await loadSharp()
            const metadata = await sharp(input).metadata()
            return { width: metadata.width ?? 0, height: metadata.height ?? 0 }
        } catch {
            return { width: 0, height: 0 }
        }
    }
}

/**
 * 把 Pixiv 头像/封面编码提交到编码 worker；池不可用或异常时回退主线程。
 *
 * @param kind 图片种类
 * @param input 上游原始字节
 * @returns 编码后的 WebP 与尺寸
 */
export async function encodeProfileImageOffthread(
    kind: ProfileImageKind,
    input: Buffer,
): Promise<EncodedProfileImage> {
    if (!thumbRenderPool) {
        return encodeProfileImage(kind, input)
    }
    try {
        const result = await thumbRenderPool.run<{
            data: Uint8Array
            width: number
            height: number
        }>({
            kind: 'encode-profile',
            payload: { imageKind: kind, input: new Uint8Array(input) },
        })
        return { data: Buffer.from(result.data), width: result.width, height: result.height }
    } catch {
        return encodeProfileImage(kind, input)
    }
}

/** 缩略图解码/编码并发上限：限制同时在途的 sharp/libvips 位图，避免批量预热与按需请求叠加造成内存峰值。 */
const thumbRenderConcurrency = 6

/** 当前在途的缩略图渲染数。 */
let thumbRenderActive = 0

/** 等待缩略图渲染槽位的队列。 */
const thumbRenderQueue: (() => void)[] = []

/**
 * 在全局缩略图并发槽位内执行一次渲染任务；槽位释放后唤醒队首任务。
 *
 * @param task 渲染任务
 * @returns 渲染结果
 */
function scheduleThumbRender(
    task: () => Promise<{ data: Buffer; fingerprint: string }>,
): Promise<{ data: Buffer; fingerprint: string }> {
    return new Promise((resolve, reject) => {
        const run = (): void => {
            thumbRenderActive += 1
            Promise.resolve()
                .then(task)
                .then(resolve, reject)
                .finally(() => {
                    thumbRenderActive -= 1
                    const next = thumbRenderQueue.shift()
                    next?.()
                })
        }
        if (thumbRenderActive < thumbRenderConcurrency) {
            run()
        } else {
            thumbRenderQueue.push(run)
        }
    })
}

/** 缩略图预热参数。 */
export interface WarmAlbumThumbnailsOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，缓存位于其下的 `cache` 目录 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 尺寸档位 */
    readonly size: ThumbSize
    /** 仅处理指定资产序号 */
    readonly seqs?: readonly number[]
    /** JPEG 质量 1-100，取设置里的缩略图质量 */
    readonly quality?: number
    /** 当前时间，便于测试 */
    readonly now?: number
    /** 取消信号，命中后立即停止处理剩余资产 */
    readonly signal?: AbortSignal
    /** 单条进度回调，参数为本次调用内已处理数与待处理总数（含跳过与失败） */
    readonly onProgress?: (done: number, total: number) => void
}

/** 缩略图预热结果。 */
export interface WarmAlbumThumbnailsResult extends WarmThumbnailsResult {
    /** 是否因取消信号提前停止 */
    readonly stopped: boolean
    /** 本次实际新生成（写入索引）的资产序号；供渲染层只刷新真正变化的瓦片 */
    readonly generatedSeqs: number[]
}

/** 待预热资产行。 */
interface WarmAssetRow {
    /** 资产序号 */
    readonly seq: number
    /** 资产序号十六进制，用于识别历史分片存储键 */
    readonly seq_hex: string
    /** 相对媒体根的存储键 */
    readonly storage_key: string
    /** 媒体类型 */
    readonly kind: string
    /** 原始文件 SHA-256，可能为空 */
    readonly sha256: string | null
}

/**
 * 读取比目标档位更大的已生成缩略图，供缩小一档使用。
 *
 * 小档位 pack 丢失或损坏时，从大档位缩图比重解码原图快得多；
 * 逐档尝试到 4096，全部缺失时返回 null，调用方回落原图。
 *
 * @param database 应用数据库
 * @param cacheRoot 缓存目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 目标档位
 * @returns 可用的较大档位缩略图字节；都没有时为 null
 */
async function readLargerTierThumb(
    database: AppDatabase,
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: ThumbSize,
): Promise<Buffer | null> {
    for (const tier of [1024, 2048, 4096] as const) {
        if (tier <= size) {
            continue
        }
        const hit = await readThumbAt(database, cacheRoot, albumId, assetSeq, tier)
        if (hit && hit.data.length > 0) {
            return hit.data
        }
    }
    return null
}

/**
 * 为相册中缺少指定尺寸缩略图的资产补齐缓存。
 *
 * 单次最多处理 500 条未就绪资产；视频与单条失败均跳过，不中断后续处理。
 * 每处理 8 条让出一次事件循环，保证预热期间相册列表、缩略图协议与任务状态的
 * IPC 请求仍能及时返回。每条资产处理后回调一次 `onProgress`；`signal` 命中时
 * 立即停止处理剩余资产，已写入的缩略图保留。
 *
 * @param options 预热参数
 * @returns 成功写入的缩略图数量、失败数量与是否被取消
 */
export async function warmAlbumThumbnails(
    options: WarmAlbumThumbnailsOptions,
): Promise<WarmAlbumThumbnailsResult> {
    const album = options.database
        .prepare('SELECT root_path, kind FROM albums WHERE id = ?')
        .get(options.albumId) as { root_path: string; kind: string } | undefined
    if (!album || album.root_path.trim() === '') {
        return { queued: 0, failed: 0, stopped: false, generatedSeqs: [] }
    }

    // 媒体根就是相册文件夹（关联相册为源目录本身）。
    const mediaRoot = resolve(album.root_path)
    /** 散装相册的存储键是文件绝对路径，需要按形态分别校验（ENG-07）。 */
    const loose = isLooseAlbum(album.kind, album.root_path)
    const cacheRoot = join(options.dataDir, 'cache')
    // 数据根里的 pack 可能被用户清理或写坏；索引仍标 ready 时下面的查询会跳过资产，
    // 缩略图就永远不再生成。先做一次完整性校验，把失效索引打回 pending。
    ensureThumbPackIndex(options.database, cacheRoot, options.size)
    // 单次预热上限 500；超出的序号留给后续任务，避免 SQL 变量数超限与长事务。
    const seqs =
        options.seqs && options.seqs.length > 0
            ? [...new Set(options.seqs)].slice(0, warmLimit)
            : []
    const seqFilter = seqs.length > 0 ? ` AND a.seq IN (${seqs.map(() => '?').join(', ')})` : ''
    const failedCutoff = toUnixSeconds((options.now ?? Date.now()) - failedCooldownMs)
    const rows = options.database
        .prepare(
            `SELECT a.seq, a.seq_hex, a.storage_key, a.kind, a.sha256
             FROM assets a
             WHERE a.album_id = ? AND a.deleted_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM thumbs.thumb_index t
                   WHERE t.album_id = a.album_id AND t.asset_seq = a.seq
                     AND t.size = ? AND t.state = 'ready'
               )
               AND NOT EXISTS (
                   SELECT 1 FROM thumbs.thumb_index t
                   WHERE t.album_id = a.album_id AND t.asset_seq = a.seq
                     AND t.size = ? AND t.state = 'failed' AND t.updated_at > ?
               )${seqFilter}
             ORDER BY a.seq
             LIMIT ?`,
        )
        .all(
            options.albumId,
            options.size,
            options.size,
            failedCutoff,
            ...seqs,
            warmLimit,
        ) as unknown as WarmAssetRow[]

    let queued = 0
    let failed = 0
    let done = 0
    let stopped = false
    /** 已生成但尚未落盘的缩略图；攒满一批或收尾（含取消）时统一写 pack 与索引。 */
    const pending: PutThumbBatchItem[] = []
    /** 实际写入索引的资产序号：用于精确通知渲染层刷新哪些瓦片。 */
    const generatedSeqs: number[] = []

    /**
     * 把当前待落盘的缩略图整批写出；批量失败时回退逐条写入并记录失败状态。
     *
     * @returns 无
     */
    const flushPending = async (): Promise<void> => {
        if (pending.length === 0) {
            return
        }
        const items = pending.splice(0, pending.length)
        try {
            await putThumbBatch({
                database: options.database,
                cacheRoot,
                albumId: options.albumId,
                size: options.size,
                items,
                now: options.now,
            })
            queued += items.length
            for (const item of items) {
                generatedSeqs.push(item.assetSeq)
            }
        } catch {
            for (const item of items) {
                try {
                    await putThumb({
                        database: options.database,
                        cacheRoot,
                        albumId: options.albumId,
                        assetSeq: item.assetSeq,
                        size: options.size,
                        data: item.data,
                        fingerprint: item.fingerprint,
                        now: options.now,
                    })
                    queued += 1
                    generatedSeqs.push(item.assetSeq)
                } catch (error) {
                    // 记录失败原因，避免每次浏览都对同一张图重复尝试并静默失败。
                    failed += 1
                    markThumbState(
                        options.database,
                        options.albumId,
                        item.assetSeq,
                        options.size,
                        'failed',
                        error instanceof Error ? error.message : '缩略图写入失败',
                    )
                }
            }
        }
    }

    /**
     * 处理单条资产：生成缩略图，失败时记录状态便于界面提示。
     *
     * @param row 待预热的资产行
     * @returns 无
     */
    const processRow = async (row: WarmAssetRow): Promise<void> => {
        if (options.signal?.aborted === true) {
            stopped = true
            return
        }
        if (row.kind === 'image') {
            // storage_key 可能来自外部相册包，必须防越界/符号链接逃逸（ENG-07）。
            const path = resolveAlbumAssetPath(mediaRoot, row.storage_key, loose, row.seq_hex)
            try {
                const { data, fingerprint } = await renderThumbShared(
                    options.albumId,
                    row.seq,
                    options.size,
                    async () => {
                        // 先找更大的档位：从已生成的 1024/2048 缩一档，比重新解码原图快一个量级，
                        // 也是小档位 pack 丢失后最快的恢复路径。
                        const larger = await readLargerTierThumb(
                            options.database,
                            cacheRoot,
                            options.albumId,
                            row.seq,
                            options.size,
                        )
                        const thumbData = await renderThumbnailOffthread(
                            larger ?? path,
                            options.size,
                            options.quality ?? 75,
                        )
                        const thumbFingerprint =
                            row.sha256 && row.sha256 !== ''
                                ? row.sha256
                                : `${String(options.size)}-${String(Math.trunc((await stat(path)).mtimeMs))}`
                        return { data: thumbData, fingerprint: thumbFingerprint }
                    },
                )
                pending.push({ assetSeq: row.seq, data, fingerprint })
                if (pending.length >= warmPersistBatchSize) {
                    await flushPending()
                }
            } catch (error) {
                // 记录失败原因，避免每次浏览都对同一张图重复尝试并静默失败。
                failed += 1
                markThumbState(
                    options.database,
                    options.albumId,
                    row.seq,
                    options.size,
                    'failed',
                    error instanceof Error ? error.message : '缩略图生成失败',
                )
            }
        }
        done += 1
        options.onProgress?.(done, rows.length)
        if (done % warmYieldInterval === 0) {
            // 让出事件循环，避免长时间占用引擎线程而饿死其它 IPC 请求。
            await new Promise((resolve) => setImmediate(resolve))
        }
    }

    // 与编码 worker 池和按需生成并发保持一致：首屏多张缺图时不再排队几十秒。
    const concurrency = Math.min(6, Math.max(1, rows.length))
    // 固定数量 worker 顺序取行：替代 p-limit 的 map 语义，p-limit 已删除。
    let cursor = 0
    const workers = Array.from({ length: concurrency }, async () => {
        for (;;) {
            if (options.signal?.aborted === true) {
                stopped = true
                return
            }
            const row = rows[cursor]
            cursor += 1
            if (row === undefined) {
                return
            }
            await processRow(row)
        }
    })
    await Promise.all(workers)
    // 收尾冲刷：取消时已生成的缩略图同样保留（与原逐条落盘语义一致）。
    await flushPending()
    if (options.signal?.aborted === true) {
        stopped = true
    }
    return { queued, failed, stopped, generatedSeqs }
}

/**
 * 清除相册的高清缩略图索引，并回收 pack 中的死字节。
 *
 * 只删除该相册的 `thumb_index` 行，其它相册仍在引用的条目会被保留。
 * 64 档是随相册携带的基础占位图，清空后无法从其它设备立即显示小图，
 * 因此不属于可清理缓存：它的索引行与相册包中的副本都保留，其余档位照旧删除。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录
 * @param albumId 相册 ID
 * @returns 删除的索引行数与回收的字节数
 */
export async function purgeAlbumThumbnails(
    database: AppDatabase,
    dataDir: string,
    albumId: string,
): Promise<PurgeThumbnailsResult> {
    const row = thumbsPrepare(
        database,
        'SELECT COUNT(*) AS count FROM thumb_index WHERE album_id = ? AND size <> 64',
    ).get(albumId) as { count: number } | undefined
    const removed = row?.count ?? 0
    if (removed === 0) {
        return { removed, reclaimedBytes: 0 }
    }
    thumbsPrepare(database, 'DELETE FROM thumb_index WHERE album_id = ? AND size <> 64').run(
        albumId,
    )
    const compacted = await compactThumbPacks(database, dataDir)
    return { removed, reclaimedBytes: compacted.bytes }
}
