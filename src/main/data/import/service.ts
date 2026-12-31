import { randomBytes } from 'node:crypto'
import { rmSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { AppError } from '../../../renderer/contracts'
import { unbindAdoptedLoose } from '../album/loose'
import type { AppDatabase } from '../database'
import { allocateSequenceLocked } from '../id'
import {
    acquireAlbumLock,
    acquireFileLock,
    albumWriteLockPath,
    heartbeatAlbumLock,
    releaseAlbumLock,
} from '../locks'
import type { TaskCenter } from '../jobs'
import { mergeAssetTagIds, resolveTagIds } from '../tags'
import { getGlobalTag } from '../tags/tags'
import { deleteAssetsWithinLock } from '../media/trash'
import { albumImportTempPath } from '../album/layout'
import { openAlbumStore } from '../album/album-store'
import { copyFileAndHash, copyFileOnly } from './hash'
import { probeIoProfile } from './io-profile'
import { probeFileMetadata, probeImageSize } from './probe'
import { scanMediaFiles, type MediaFile } from './scanner'
import { flushKnownSha256Cache, lookupKnownSha256, rememberKnownSha256 } from './sha-cache'
import { insertPreparedAsset, writeAsset, type PreparedAssetRow } from './writer'
import { toUnixSeconds } from '../util/time'
import { coreLogger } from '../util/logger'
import { isDeviceUnavailableFailure } from '../io/device-errors'

/** 导入依赖。 */
export interface ImportDependencies {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册数据目录；序号与导入锁写在这里，不落媒体根 */
    readonly dataDir: string
    /** 媒体根绝对路径 */
    readonly mediaRoot: string
    /** 相册 ID */
    readonly albumId: number
    /** 当前设备 ID */
    readonly deviceId: string
    /** 任务中心，用于进度与取消 */
    readonly taskCenter?: TaskCenter
    /** 可注入时钟 */
    readonly now?: () => number
    /**
     * 可注入的「复制并哈希」实现，默认主线程流式完成。
     *
     * 把源文件写到相册根目录里的临时文件，并在同一遍读取中返回摘要；
     * 默认实现与哈希 worker 共用 {@link copyFileAndHash}，摘要对应最终落盘字节。
     */
    readonly copyAndHash?: (
        sourcePath: string,
        destinationPath: string,
        signal?: AbortSignal,
    ) => Promise<string>
    /** 覆盖探测得到的并发度 */
    readonly ioConcurrency?: number
}

/** 导入运行参数。 */
export interface ImportRunOptions {
    /** 主源，可以是目录或单个媒体文件 */
    readonly sourceRoot: string
    /** 额外的源（文件或目录），与主源一起扫描 */
    readonly sources?: readonly string[]
    /** 复用已有导入任务 ID，用于断点恢复 */
    readonly taskId?: string
    /** 外部取消信号 */
    readonly signal?: AbortSignal
    /** 最大文件数 */
    readonly maxFiles?: number
    /** 是否包含隐藏文件 */
    readonly includeHidden?: boolean
    /**
     * 重复处理方式：
     * - `auto`（默认）内容重复只留一份并优先保留非「副本/copy」命名的原件，
     *   同名不同内容自动追加 `_1/_2/…`；
     * - `overwrite` 同名或同内容覆盖前一个（旧条目进回收站）；
     * - `skip` 保留前一个，丢弃后来者；
     * - `coexist` 全部保留，名尾追加 `(1)(2)(3)`。
     */
    readonly onDuplicate?: 'auto' | 'overwrite' | 'skip' | 'coexist'
    /** 导入成功后追加的标签 ID（只影响真正入库的条目） */
    readonly autoTagIds?: readonly string[]
    /**
     * 每成功入库一张资产就回调一次，参数为当前新增的资产序号（通常 1 个元素）。
     *
     * 用于导入与分析并行：调用方收到序号后即可排队分析，不必等整批导入结束。
     * 回调抛出的异常会被忽略，不影响导入计数、返回结构与失败/取消语义。
     */
    readonly onImported?: (seqs: readonly number[]) => void
}

/** 导入汇总。 */
export interface ImportSummary {
    /** 导入任务 ID */
    readonly taskId: string
    /** 扫描到的文件总数 */
    readonly total: number
    /** 新导入数量 */
    readonly imported: number
    /** 去重跳过数量 */
    readonly duplicated: number
    /** 失败数量 */
    readonly failed: number
    /** 已完成而跳过的数量 */
    readonly skipped: number
    /** 是否被取消 */
    readonly cancelled: boolean
    /** 本次新入库的资产序号，供后续分析任务使用 */
    readonly importedSeqs: readonly number[]
}

/** 已登记的导入项。 */
interface ImportItemRow {
    source_path: string
    status: string
    asset_seq: number | null
}

/** 导入任务记录的源类型。 */
type ImportSourceType = 'file' | 'folder' | 'mixed'

/**
 * 按实际路径判断本次导入的源类型。
 *
 * 单个文件记为 file，纯目录记为 folder，文件与目录混合记为 mixed；
 * 不存在的路径按目录处理，由后续扫描给出明确错误。
 *
 * @param roots 全部源路径
 * @returns 源类型
 */
function classifyImportSourceType(roots: readonly string[]): ImportSourceType {
    const kinds = new Set<'file' | 'folder'>()
    for (const root of roots) {
        try {
            kinds.add(statSync(root).isFile() ? 'file' : 'folder')
        } catch {
            kinds.add('folder')
        }
    }
    if (kinds.size === 1 && kinds.has('file')) {
        return 'file'
    }
    if (kinds.size > 1) {
        return 'mixed'
    }
    return 'folder'
}

/**
 * 写入导入任务行（不存在时创建）。
 *
 * @param database 应用数据库
 * @param taskId 任务 ID
 * @param albumId 相册 ID
 * @param sourceType 源类型
 * @param sourceRoot 主源
 * @param now 当前时间
 * @returns 无
 */
function ensureTaskRow(
    database: AppDatabase,
    taskId: string,
    albumId: number,
    sourceType: ImportSourceType,
    sourceRoot: string,
    now: number,
): void {
    database
        .prepare(
            `INSERT OR IGNORE INTO import_tasks (task_id, album_id, source_type, source_root,
                options_json, status, total, processed, imported, duplicated, failed, created_at)
             VALUES (?, ?, ?, ?, '{}', 'pending', 0, 0, 0, 0, 0, ?)`,
        )
        .run(taskId, albumId, sourceType, sourceRoot, toUnixSeconds(now))
}

/**
 * 更新导入任务状态与计数。
 *
 * @param database 应用数据库
 * @param taskId 任务 ID
 * @param values 更新字段
 * @returns 无
 */
function updateTaskRow(
    database: AppDatabase,
    taskId: string,
    values: Partial<{
        status: string
        total: number
        processed: number
        imported: number
        duplicated: number
        failed: number
        startedAt: number
        finishedAt: number
        error: string
    }>,
): void {
    const columns: string[] = []
    const params: (string | number)[] = []
    const mapping: Record<string, string> = {
        status: 'status',
        total: 'total',
        processed: 'processed',
        imported: 'imported',
        duplicated: 'duplicated',
        failed: 'failed',
        startedAt: 'started_at',
        finishedAt: 'finished_at',
        error: 'error',
    }
    for (const [key, column] of Object.entries(mapping)) {
        const value = values[key as keyof typeof values]
        if (value !== undefined) {
            columns.push(`${column} = ?`)
            params.push(
                (key === 'startedAt' || key === 'finishedAt') && typeof value === 'number'
                    ? toUnixSeconds(value)
                    : value,
            )
        }
    }
    if (columns.length === 0) {
        return
    }
    database
        .prepare(`UPDATE import_tasks SET ${columns.join(', ')} WHERE task_id = ?`)
        .run(...params, taskId)
}

/**
 * 读取自动标签的显示名；不存在的 ID 直接忽略。
 *
 * @param database 应用数据库
 * @param tagIds 标签 ID 列表
 * @returns 标签名列表
 */
function readAutoTagNames(database: AppDatabase, tagIds: readonly string[]): string[] {
    const unique = [...new Set(tagIds)]
    if (unique.length === 0) {
        return []
    }
    return unique
        .map((id) => getGlobalTag(database, id))
        .filter((tag): tag is NonNullable<typeof tag> => tag !== null)
        .sort((left, right) => left.nameKey.localeCompare(right.nameKey))
        .map((tag) => tag.name)
}

/**
 * 判断文件名是否带「副本」语义。
 *
 * 覆盖资源管理器与常见图床的命名：`xxx - Copy`、`xxx - Copy (2)`、`xxx（副本）`、
 * `xxx 副本 2` 等。用于「自动」模式判断内容重复时优先保留哪一份。
 *
 * @param filename 文件名
 * @returns 带副本语义返回 true
 */
function isCopyName(filename: string): boolean {
    const dot = filename.lastIndexOf('.')
    const base = dot > 0 ? filename.slice(0, dot) : filename
    return /(?:\bcopy\b|副本)(?:\s*[(（]\d+[)）]|\s*\d+)?\s*$/i.test(base)
}

/**
 * 为相册内的重名文件生成一个可用文件名。
 *
 * 后缀风格由调用方决定：共存模式用 `(1)(2)`，自动模式的同名冲突用 `_1_2`。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param filename 原始文件名
 * @param style 后缀风格
 * @returns 相册内未被占用的文件名
 */
function uniqueFilename(
    database: AppDatabase,
    albumId: number,
    filename: string,
    style: 'paren' | 'underscore' = 'paren',
    extraTaken: (name: string) => boolean = () => false,
    existing: (name: string) => boolean = (name) =>
        findActiveFileByName(database, albumId, name) !== null,
): string {
    const dot = filename.lastIndexOf('.')
    const base = dot > 0 ? filename.slice(0, dot) : filename
    const ext = dot > 0 ? filename.slice(dot) : ''
    let candidate = filename
    let index = style === 'paren' ? 2 : 1
    while (existing(candidate) || extraTaken(candidate)) {
        candidate =
            style === 'paren'
                ? `${base} (${String(index)})${ext}`
                : `${base}_${String(index)}${ext}`
        index += 1
    }
    return candidate
}

/** 转义 LIKE 模式中的通配符，文件名里的 %、_ 按字面量匹配。 */
function escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/g, '\\$&')
}

/**
 * 按文件名（存储键的 basename）查找相册内第一个匹配的活动资产。
 *
 * 先用存储键后缀 LIKE 取候选，再在 JS 里按 basename 精确比较；
 * 不再为一次重名检查把整册资产读成完整对象。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param filename 目标文件名
 * @returns 命中的资产序号与文件名；没有时为 null
 */
function findActiveFileByName(
    database: AppDatabase,
    albumId: number,
    filename: string,
): { seq: number; filename: string } | null {
    const rows = openAlbumStore(database, albumId)
        .prepare(
            `SELECT f.file_id AS file_id, f.storage_key AS storage_key
             FROM album_files f
             WHERE f.album_id = ? AND f.deleted_at IS NULL
               AND f.storage_key LIKE ? ESCAPE '\\'
             ORDER BY f.file_id ASC`,
        )
        .all(albumId, `%${escapeLikePattern(filename)}`) as {
        file_id: number
        storage_key: string
    }[]
    for (const row of rows) {
        const name = basename(String(row.storage_key).replaceAll('\\', '/'))
        if (name === filename) {
            return { seq: Number(row.file_id), filename: name }
        }
    }
    return null
}

/**
 * 登记导入项，已存在的保留原状态。
 *
 * @param database 应用数据库
 * @param taskId 任务 ID
 * @param files 扫描结果
 * @param now 当前时间
 * @returns 无
 */
async function registerItems(
    database: AppDatabase,
    taskId: string,
    files: readonly MediaFile[],
    now: number,
): Promise<void> {
    const insert = database.prepare(
        `INSERT OR IGNORE INTO import_items (task_id, source_path, size, status, updated_at)
         VALUES (?, ?, ?, 'pending', ?)`,
    )
    // 分批写入：10 万行单事务会长时间持有写锁并阻塞其它 IPC。
    for (let start = 0; start < files.length; start += 500) {
        const chunk = files.slice(start, start + 500)
        database.transaction(() => {
            for (const file of chunk) {
                insert.run(taskId, file.path, file.size, toUnixSeconds(now))
            }
        })
        if (start + 500 < files.length) {
            await new Promise<void>((resolveYield) => setImmediate(resolveYield))
        }
    }
}

/**
 * 读取导入任务已成功入库的资产序号。
 *
 * @param database 应用数据库
 * @param taskId 导入任务 ID
 * @returns 资产序号列表
 */
export function collectImportedSeqs(database: AppDatabase, taskId: string): number[] {
    const rows = database
        .prepare(
            `SELECT asset_seq FROM import_items
             WHERE task_id = ? AND status = 'imported' AND asset_seq IS NOT NULL
             ORDER BY asset_seq`,
        )
        .all(taskId) as unknown as { asset_seq: number }[]
    return rows.map((row) => row.asset_seq)
}

/**
 * 执行导入，支持断点恢复与取消。
 *
 * 已导入或已去重的条目在恢复时直接跳过，不重复分配序号。
 *
 * @param dependencies 导入依赖
 * @param options 运行参数
 * @returns 导入汇总
 */
export async function runImport(
    dependencies: ImportDependencies,
    options: ImportRunOptions,
): Promise<ImportSummary> {
    const { database, dataDir, mediaRoot, albumId } = dependencies
    // 已知哈希缓存与预览导入共用，落在数据根（app.db 同目录）下的小文件里。
    const hashCacheRoot = dirname(database.path)
    const nowFn = dependencies.now ?? Date.now
    const taskId = options.taskId ?? randomBytes(8).toString('hex')
    const startedAt = nowFn()
    const sourceType = classifyImportSourceType([options.sourceRoot, ...(options.sources ?? [])])
    ensureTaskRow(database, taskId, albumId, sourceType, options.sourceRoot, startedAt)
    updateTaskRow(database, taskId, { status: 'running', startedAt })

    const taskCenter = dependencies.taskCenter
    const centerTask =
        taskCenter?.get(taskId) ?? taskCenter?.create({ id: taskId, type: 'import', albumId })
    if (centerTask && centerTask.status === 'pending') {
        taskCenter?.start(taskId)
    }

    const isCancelled = (): boolean =>
        options.signal?.aborted === true || taskCenter?.isCancelled(taskId) === true

    let imported = 0
    let duplicated = 0
    let failed = 0
    let skipped = 0
    let processed = 0
    let cancelled = false
    let total = 0
    const importedSeqs: number[] = []
    let writeLock: Awaited<ReturnType<typeof acquireFileLock>> | undefined
    /** 两把锁共用的心跳计时器：相册写入锁与相册数据库锁同时刷新。 */
    let lockHeartbeat: NodeJS.Timeout | undefined

    try {
        // 锁冲突也要走统一收尾，否则任务会永远停在 running。
        acquireAlbumLock(database, albumId, {
            kind: 'import',
            taskId,
            pid: process.pid,
            now: startedAt,
        })
        // 导入全程持有相册写入锁：导入、回收站、标签、同步与压缩在同一相册内串行，
        // 这也是各库可以关闭 WAL 的前提。两把锁都按 30 秒心跳刷新，
        // 整册导入超过 30 分钟也不会被判成陈旧锁而让第二个任务并行写入。
        writeLock = await acquireFileLock(albumWriteLockPath(dataDir), {
            now: startedAt,
            timeoutMs: 30_000,
        })
        const locked = writeLock
        const albumTaskId = taskId
        lockHeartbeat = setInterval(() => {
            locked.heartbeat()
            // 文件锁与数据库锁都要刷新：任一超时都会让同一相册被第二个任务并行写入。
            heartbeatAlbumLock(database, albumId, albumTaskId)
        }, 30_000)
        lockHeartbeat.unref()
        const files = await (async (): Promise<MediaFile[]> => {
            const collected: MediaFile[] = []
            // 多源按给定顺序扫描，relativePath 各自相对自己的根，避免不同根的同名文件互相覆盖。
            for (const root of [options.sourceRoot, ...(options.sources ?? [])]) {
                for await (const file of scanMediaFiles(root, {
                    signal: options.signal,
                    includeHidden: options.includeHidden,
                    maxFiles: options.maxFiles,
                })) {
                    collected.push(file)
                }
            }
            return collected
        })()
        if (files.length === 0) {
            throw new AppError(
                'BAD_REQUEST',
                '没有找到可导入的媒体文件，请确认源路径存在且包含受支持的图片或视频',
            )
        }
        total = files.length
        await registerItems(database, taskId, files, nowFn())
        updateTaskRow(database, taskId, { total })
        taskCenter?.progress(taskId, 0, total)

        const profile = await probeIoProfile(options.sourceRoot, files)
        const concurrency = Math.max(
            1,
            Math.min(dependencies.ioConcurrency ?? profile.concurrency, Math.max(1, files.length)),
        )

        let maxAssetSeq = openAlbumStore(database, albumId).nextFileId() - 1

        // 一次性预留整批序号：写入 sequence.json 的次数从「每张一次」降为「每批一次」。
        // 取消/失败留下的空洞是设计允许的；maxAssetSeq 保证恢复时不与已有资产冲突。
        // 导入全程持有相册写入锁，序号直接在锁内分配，不做二次加锁。
        const reservation =
            files.length > 0
                ? allocateSequenceLocked(dataDir, files.length, {
                      maxAssetSeq,
                      now: nowFn(),
                  })
                : null
        let nextSeq = reservation?.start ?? 1
        /**
         * 取下一个预分配序号。
         *
         * 单线程内自增，调用方必须位于串行写锁内或保证同一时刻只有一个消费者。
         *
         * @returns 资产序号
         */
        const takeSeq = (): number => {
            const value = nextSeq
            nextSeq += 1
            return value
        }

        const items = database
            .prepare('SELECT source_path, status, asset_seq FROM import_items WHERE task_id = ?')
            .all(taskId) as unknown as ImportItemRow[]
        const statusByPath = new Map(items.map((item) => [item.source_path, item]))
        const markItem = database.prepare(
            `UPDATE import_items SET status = ?, sha256 = ?, asset_seq = ?, error = ?, updated_at = ?
             WHERE task_id = ? AND source_path = ?`,
        )
        const copyAndHasher = dependencies.copyAndHash ?? copyFileAndHash
        /** 自动标签的显示名；每个资产入库后追加，跳过与失败的条目不受影响。 */
        const autoTagNames = readAutoTagNames(database, options.autoTagIds ?? [])
        /** 去重策略；未指定时按「自动」。 */
        const duplicateMode = options.onDuplicate ?? 'auto'
        /** 内容重复是否另存一份。 */
        const keepDuplicates = duplicateMode === 'coexist'

        /** 一批待登记的资产行：文件已落盘，数据库写入合并成一次事务。 */
        interface PendingWrite {
            /** 应用数据库资产行 */
            readonly row: PreparedAssetRow
            /** 自动标签名 */
            readonly tags: readonly string[]
            /** 来源路径，用于回写导入项 */
            readonly sourcePath: string
            /** 内容哈希 */
            readonly sha256: string
            /** 入库时间 */
            readonly now: number
        }
        let pendingWrites: PendingWrite[] = []
        /** 待提交内容哈希，避免批量窗口内的同内容文件漏过去重。 */
        const pendingByHash = new Map<
            string,
            { seq: number; filename: string; pending: true; entry: PendingWrite }
        >()
        /** 待提交文件名，避免批量窗口内的同名文件互相覆盖。 */
        const pendingByName = new Map<string, PendingWrite>()
        /**
         * 导入期间的活动资产索引：文件名 → 首个序号、哈希 → 首个序号。
         *
         * 任务开始时一次性建立，写入成功与覆盖删除时同步维护；查重与重名判断走 O(1) 查询，
         * 不再为每个文件扫描整册资产。
         */
        const knownByName = new Map<string, { seq: number; filename: string }>()
        const knownByHash = new Map<string, { seq: number; filename: string }>()
        const knownBySeq = new Map<number, { filename: string; sha256: string | null }>()
        {
            const indexedRows = openAlbumStore(database, albumId)
                .prepare(
                    `SELECT f.file_id AS file_id, f.storage_key AS storage_key, e.sha256 AS sha256
                     FROM album_files f
                     LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id
                     WHERE f.album_id = ? AND f.deleted_at IS NULL
                     ORDER BY f.file_id ASC`,
                )
                .all(albumId) as { file_id: number; storage_key: string; sha256: string | null }[]
            for (const row of indexedRows) {
                const seq = Number(row.file_id)
                const filename = basename(String(row.storage_key).replaceAll('\\', '/'))
                const hash = row.sha256 === null || row.sha256 === '' ? null : String(row.sha256)
                knownBySeq.set(seq, { filename, sha256: hash })
                if (!knownByName.has(filename)) {
                    knownByName.set(filename, { seq, filename })
                }
                if (hash !== null && !knownByHash.has(hash)) {
                    knownByHash.set(hash, { seq, filename })
                }
            }
        }
        /**
         * 把成功落库的资产加入内存索引。
         *
         * @param seq 资产序号
         * @param filename 文件名
         * @param sha256 内容哈希
         * @returns 无
         */
        const rememberKnown = (seq: number, filename: string, sha256: string | null): void => {
            knownBySeq.set(seq, { filename, sha256 })
            if (!knownByName.has(filename)) {
                knownByName.set(filename, { seq, filename })
            }
            if (sha256 !== null && sha256 !== '' && !knownByHash.has(sha256)) {
                knownByHash.set(sha256, { seq, filename })
            }
        }
        /**
         * 从内存索引移除被覆盖删除的资产；删除的是首个候选时重新扫描其余记录补位。
         *
         * @param seq 已删除的资产序号
         * @returns 无
         */
        const forgetKnown = (seq: number): void => {
            const entry = knownBySeq.get(seq)
            if (entry === undefined) {
                return
            }
            knownBySeq.delete(seq)
            if (knownByName.get(entry.filename)?.seq === seq) {
                knownByName.delete(entry.filename)
                for (const [otherSeq, other] of knownBySeq) {
                    if (other.filename === entry.filename) {
                        knownByName.set(entry.filename, { seq: otherSeq, filename: other.filename })
                        break
                    }
                }
            }
            if (entry.sha256 !== null && knownByHash.get(entry.sha256)?.seq === seq) {
                knownByHash.delete(entry.sha256)
                for (const [otherSeq, other] of knownBySeq) {
                    if (other.sha256 === entry.sha256) {
                        knownByHash.set(entry.sha256, { seq: otherSeq, filename: other.filename })
                        break
                    }
                }
            }
        }
        /** 批量提交阈值：超过后立刻落库，避免长导入占用过多内存。 */
        const batchSize = 32
        /**
         * 把本批资产行、标签与导入项状态放进一个事务。
         *
         * 事务内全部是同步操作，不会跨越文件复制的 `await`；失败时回滚数据库并删除
         * 本批已落盘的文件，避免留下无记录的媒体。
         *
         * @returns 无
         */
        const flushPendingWrites = (): void => {
            if (pendingWrites.length === 0) {
                return
            }
            const batch = pendingWrites
            pendingWrites = []
            const store = openAlbumStore(database, albumId)
            let albumCommitted = false
            try {
                database.transaction(() => {
                    store.transaction(() => {
                        for (const pending of batch) {
                            const row = pending.row
                            insertPreparedAsset(database, row)
                            if (pending.tags.length > 0) {
                                mergeAssetTagIds(
                                    database,
                                    albumId,
                                    row.seq,
                                    resolveTagIds(database, albumId, pending.tags, pending.now),
                                )
                            }
                        }
                    })
                    albumCommitted = true
                    for (const pending of batch) {
                        markItem.run(
                            'imported',
                            pending.sha256,
                            pending.row.seq,
                            null,
                            toUnixSeconds(pending.now),
                            taskId,
                            pending.sourcePath,
                        )
                    }
                })
            } catch (error) {
                if (albumCommitted) {
                    try {
                        store.transaction(() => {
                            for (const pending of batch) {
                                store.deleteFile(pending.row.seq)
                            }
                        })
                    } catch (rollbackError) {
                        coreLogger.error(
                            'Failed to compensate album rows after import batch failure',
                            {
                                albumId,
                                taskId,
                                error:
                                    rollbackError instanceof Error
                                        ? rollbackError.message
                                        : String(rollbackError),
                            },
                        )
                    }
                }
                pendingByHash.clear()
                pendingByName.clear()
                for (const pending of batch) {
                    try {
                        rmSync(pending.row.targetPath, { force: true })
                    } catch {
                        // 清理失败时由后续缺失文件检查兜底，不覆盖原始异常。
                    }
                }
                throw error
            }
            pendingByHash.clear()
            pendingByName.clear()
            for (const pending of batch) {
                rememberKnown(pending.row.seq, pending.row.filename, pending.sha256)
            }
            const seqs = batch.map((pending) => pending.row.seq)
            // 数据库可见后再通知分析任务，避免它按序号查不到刚入库的资产。
            try {
                options.onImported?.(seqs)
            } catch {
                // 回调由调用方实现，异常不影响已提交批次。
            }
        }
        /**
         * 丢弃尚未登记的暂存批次并删除已落位文件，保持磁盘与数据库一致。
         *
         * @returns 无
         */
        const discardPendingWrites = async (): Promise<void> => {
            const batch = pendingWrites
            pendingWrites = []
            pendingByHash.clear()
            pendingByName.clear()
            await Promise.all(
                batch.map((pending) =>
                    rm(pending.row.targetPath, { force: true }).catch(() => undefined),
                ),
            )
        }
        let cursor = 0
        let stopped = false
        /** 导入源设备离线（可移动盘拔出/网络盘断开）时中止整个队列，避免逐张超时。 */
        let deviceAborted = false
        let writeChain: Promise<void> = Promise.resolve()

        /**
         * 串行执行去重检查与资产写入，避免并发分配重复序号。
         *
         * @param task 受保护的操作
         * @returns 操作结果
         */
        const withWriteLock = <T>(task: () => Promise<T>): Promise<T> => {
            const run = writeChain.then(task, task)
            writeChain = run.then(
                () => undefined,
                () => undefined,
            )
            return run
        }

        /**
         * 单个并发槽位的入库循环：哈希并行，去重与写库串行。
         *
         * @returns 无
         */
        const ingestWorker = async (): Promise<void> => {
            while (!stopped) {
                if (isCancelled()) {
                    stopped = true
                    cancelled = true
                    return
                }
                try {
                    await taskCenter?.waitIfPaused(taskId, options.signal)
                } catch {
                    stopped = true
                    cancelled = true
                    return
                }
                const index = cursor
                cursor += 1
                const file = files[index]
                if (!file) {
                    return
                }
                // 先播报正在处理的文件：大文件复制与哈希可能耗时数秒，
                // 若只在完成后推进度，界面会长时间停在上一张。
                taskCenter?.setCurrent(taskId, basename(file.path))
                processed += 1
                const existing = statusByPath.get(file.path)
                if (
                    existing &&
                    (existing.status === 'imported' || existing.status === 'duplicated')
                ) {
                    skipped += 1
                    if (existing.status === 'imported') {
                        imported += 1
                    } else {
                        duplicated += 1
                    }
                    taskCenter?.progress(taskId, processed, total)
                    continue
                }

                let preparedPath: string | null = null
                try {
                    // 先在锁外把源文件直接流式复制到相册根目录的隐藏临时文件，同一遍读取算哈希；
                    // 写锁内只保留去重检查、同目录原子改名与登记，临界区缩到毫秒级。
                    let sha256 = ''
                    let takenAt: number | null = null
                    let metaJson = '{}'
                    let width = 0
                    let height = 0
                    // 临时文件名独立于序号，避免占用的序号在去重时被白扔掉。
                    preparedPath = albumImportTempPath(
                        mediaRoot,
                        randomBytes(8).toString('hex'),
                        file.ext,
                    )
                    const knownSha256 = lookupKnownSha256(
                        hashCacheRoot,
                        file.path,
                        file.size,
                        file.mtimeMs,
                    )
                    if (knownSha256 !== null) {
                        // 预览或上次导入已算过且源文件未变更（路径+大小+mtime 一致）：只复制，不重复哈希。
                        await copyFileOnly(file.path, preparedPath, options.signal)
                        sha256 = knownSha256
                    } else {
                        // 哈希与落盘是同一批字节：源文件只读一遍，临时文件只写一遍且就在相册根内。
                        sha256 = await copyAndHasher(file.path, preparedPath, options.signal)
                        rememberKnownSha256(
                            hashCacheRoot,
                            file.path,
                            file.size,
                            file.mtimeMs,
                            sha256,
                        )
                    }
                    if (file.kind === 'image') {
                        const [metadata, basic] = await Promise.all([
                            probeFileMetadata(preparedPath).catch(() => null),
                            probeImageSize(preparedPath),
                        ])
                        takenAt = metadata?.takenAt ?? null
                        metaJson = metadata ? JSON.stringify(metadata.meta) : '{}'
                        width = basic?.width ?? 0
                        height = basic?.height ?? 0
                    }
                    const copiedPath = preparedPath
                    const outcome = await withWriteLock(async () => {
                        const originalName = basename(file.path)
                        const duplicate = keepDuplicates
                            ? null
                            : ((knownByHash.get(sha256) ?? pendingByHash.get(sha256)) as
                                  | { seq: number; filename: string }
                                  | {
                                        seq: number
                                        filename: string
                                        pending: true
                                        entry: PendingWrite
                                    }
                                  | null)
                        if (duplicate) {
                            const pendingEntry = (duplicate as { entry?: PendingWrite }).entry
                            // 与主分支同一判定：overwrite 覆盖旧条目；auto 仅在旧的是「副本/copy」命名
                            // 而新的是原件时接管。此前 pending 分支无条件按重复处理，overwrite/auto
                            // 对同批内容重复不生效（ENG-06）。
                            const replaceExisting =
                                duplicateMode === 'overwrite' ||
                                (duplicateMode === 'auto' &&
                                    isCopyName(duplicate.filename) &&
                                    !isCopyName(originalName))
                            if (pendingEntry !== undefined) {
                                if (!replaceExisting) {
                                    // 同一批里先入库的条目还没落库：按重复处理，不做替换。
                                    await rm(copiedPath, { force: true })
                                    preparedPath = null
                                    markItem.run(
                                        'duplicated',
                                        sha256,
                                        pendingEntry.row.seq,
                                        null,
                                        toUnixSeconds(nowFn()),
                                        taskId,
                                        file.path,
                                    )
                                    return {
                                        kind: 'duplicated' as const,
                                        seq: pendingEntry.row.seq,
                                    }
                                }
                                // 需要覆盖/接管：先把同批待写项落库使其成为真实行，再走下方统一的删除+接管。
                                flushPendingWrites()
                            }
                            if (!replaceExisting) {
                                await rm(copiedPath, { force: true })
                                preparedPath = null
                                markItem.run(
                                    'duplicated',
                                    sha256,
                                    duplicate.seq,
                                    null,
                                    toUnixSeconds(nowFn()),
                                    taskId,
                                    file.path,
                                )
                                return { kind: 'duplicated' as const, seq: duplicate.seq }
                            }
                            const removed = await deleteAssetsWithinLock({
                                database,
                                albumId,
                                seqs: [duplicate.seq],
                                now: nowFn(),
                            })
                            if (!removed.seqs.includes(duplicate.seq)) {
                                throw new Error('无法覆盖旧文件：文件可能被占用')
                            }
                            forgetKnown(duplicate.seq)
                        }
                        // 同名但内容不同：覆盖模式替换旧的，其它模式改名后入库。
                        const sameName =
                            knownByName.get(originalName) ??
                            pendingByName.get(originalName)?.row ??
                            null
                        let targetName = originalName
                        if (sameName && duplicateMode === 'overwrite') {
                            const removed = await deleteAssetsWithinLock({
                                database,
                                albumId,
                                seqs: [sameName.seq],
                                now: nowFn(),
                            })
                            if (!removed.seqs.includes(sameName.seq)) {
                                throw new Error('无法覆盖同名文件：文件可能被占用')
                            }
                            forgetKnown(sameName.seq)
                        } else if (sameName) {
                            targetName =
                                duplicateMode === 'coexist'
                                    ? uniqueFilename(
                                          database,
                                          albumId,
                                          originalName,
                                          'paren',
                                          (name) => pendingByName.has(name),
                                          (name) => knownByName.has(name),
                                      )
                                    : uniqueFilename(
                                          database,
                                          albumId,
                                          originalName,
                                          'underscore',
                                          (name) => pendingByName.has(name),
                                          (name) => knownByName.has(name),
                                      )
                        }
                        // 序号在写锁内领取：并发 worker 共享同一个计数器，锁外领取会抢号。
                        const seq = takeSeq()
                        const itemNow = nowFn()
                        const written = await writeAsset({
                            database,
                            albumId,
                            dataDir,
                            mediaRoot,
                            sourcePath: file.path,
                            // 入库保留原始文件名；冲突时按去重策略改名或接管旧位置。
                            filename: targetName,
                            ext: file.ext,
                            mime: file.mime,
                            kind: file.kind,
                            size: file.size,
                            sha256,
                            maxAssetSeq,
                            takenAt,
                            metaJson,
                            width,
                            height,
                            seq,
                            preparedPath: copiedPath,
                            now: itemNow,
                            deferInsert: true,
                        })
                        if (written.pendingRow === undefined) {
                            throw new Error('批量登记缺少文件行')
                        }
                        const pending: PendingWrite = {
                            row: written.pendingRow,
                            tags: autoTagNames,
                            sourcePath: file.path,
                            sha256,
                            now: itemNow,
                        }
                        pendingWrites.push(pending)
                        if (!keepDuplicates) {
                            pendingByHash.set(sha256, {
                                seq: written.seq,
                                filename: written.pendingRow.filename,
                                pending: true,
                                entry: pending,
                            })
                        }
                        pendingByName.set(written.pendingRow.filename, pending)
                        // 首批立刻提交：让调用方尽早创建分析任务，与导入并行；
                        // 之后按批次提交，避免每张图一次 fsync。
                        if (pendingWrites.length === 1 || pendingWrites.length >= batchSize) {
                            flushPendingWrites()
                        }
                        preparedPath = null
                        maxAssetSeq = Math.max(maxAssetSeq, written.seq)
                        return { kind: 'imported' as const, seq: written.seq }
                    })
                    // 文件已经进了这个相册：散装相册里的同路径记录自动解绑。
                    if (outcome.kind === 'imported') {
                        unbindAdoptedLoose(database, file.path)
                    }
                    if (outcome.kind === 'duplicated') {
                        duplicated += 1
                    } else {
                        imported += 1
                        importedSeqs.push(outcome.seq)
                        // 分析回调在整批落库后统一发出，保证按序号能查到资产。
                    }
                } catch (error) {
                    failed += 1
                    if (preparedPath !== null) {
                        await rm(preparedPath, { force: true }).catch(() => undefined)
                    }
                    if (isDeviceUnavailableFailure(error)) {
                        // 源设备已移除/离线：后续文件不再逐个等超时，直接中止队列。
                        stopped = true
                        deviceAborted = true
                    }
                    const message = error instanceof Error ? error.message : '未知错误'
                    markItem.run(
                        'failed',
                        null,
                        null,
                        message.slice(0, 500),
                        toUnixSeconds(nowFn()),
                        taskId,
                        file.path,
                    )
                }
                taskCenter?.progress(taskId, processed, total)
            }
        }

        try {
            // 临时文件与最终媒体同在相册根目录，先确保根目录存在（用户可能在导入前外部删除了它）。
            await mkdir(mediaRoot, { recursive: true })
            await Promise.all(
                Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, () =>
                    ingestWorker(),
                ),
            )
        } finally {
            if (isCancelled()) {
                // 取消时中断批次尚未登记：丢弃并删除暂存文件，避免提交半截批次或留下孤儿。
                await discardPendingWrites()
            } else {
                // 正常结束或异常都要把已落盘的文件登记入库，避免磁盘与数据库不一致。
                flushPendingWrites()
            }
        }
        if (deviceAborted && !isCancelled()) {
            // 在任务收尾前抛出：外层 catch 会把任务标记为失败并保留已入库条目，重试可续传。
            throw new AppError('UNAVAILABLE', '导入源设备不可用（已移除或离线），导入已中止')
        }
        if (isCancelled()) {
            cancelled = true
        }

        const status = cancelled ? 'cancelled' : 'completed'
        updateTaskRow(database, taskId, {
            status,
            processed,
            imported,
            duplicated,
            failed,
            finishedAt: nowFn(),
        })
        if (cancelled) {
            taskCenter?.cancel(taskId)
        } else if (failed > 0) {
            taskCenter?.fail(taskId, 'IMPORT_PARTIAL')
        } else {
            taskCenter?.complete(taskId, { imported, duplicated, failed })
        }
    } catch (error) {
        if (isCancelled()) {
            // 取消期间抛出的中断错误按 cancelled 收尾，保持任务终态与用户预期一致。
            cancelled = true
            updateTaskRow(database, taskId, {
                status: 'cancelled',
                processed,
                imported,
                duplicated,
                failed,
                finishedAt: nowFn(),
            })
            taskCenter?.cancel(taskId)
        } else {
            const message = error instanceof Error ? error.message : '未知错误'
            updateTaskRow(database, taskId, {
                status: 'failed',
                error: message,
                finishedAt: nowFn(),
            })
            taskCenter?.fail(taskId, 'IMPORT_FAILED')
            throw error
        }
    } finally {
        if (lockHeartbeat) {
            clearInterval(lockHeartbeat)
            lockHeartbeat = undefined
        }
        writeLock?.release()
        releaseAlbumLock(database, albumId, taskId)
        // 派生缓存落盘失败只告警：已记下的摘要留在内存，本次导入结果不受影响。
        await flushKnownSha256Cache(hashCacheRoot).catch((error: unknown) => {
            coreLogger.warn('Failed to persist import hash cache', {
                cacheRoot: hashCacheRoot,
                taskId,
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }

    return {
        taskId,
        total,
        imported,
        duplicated,
        failed,
        skipped,
        cancelled,
        importedSeqs,
    }
}
