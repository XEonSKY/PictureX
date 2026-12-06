import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { unbindAdoptedLoose } from '../album/loose'
import type { AppDatabase } from '@picturex/core/db'
import { allocateSequence } from '@picturex/core/id'
import { acquireAlbumLock, releaseAlbumLock } from '@picturex/core/locks'
import type { TaskCenter } from '@picturex/core/jobs'
import { mergeAssetTags } from '@picturex/core/tags'
import { hashFile } from './hash'
import { probeIoProfile } from './io-profile'
import { probeImageSize, probeTakenAt } from './probe'
import { scanMediaFiles, type MediaFile } from './scanner'
import { writeAsset } from './writer'

/** 导入依赖。 */
export interface ImportDependencies {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册数据目录；序号、导入锁与临时文件都写在这里，不落媒体根 */
    readonly dataDir: string
    /** 媒体根绝对路径 */
    readonly mediaRoot: string
    /** 相册 ID */
    readonly albumId: string
    /** 当前设备 ID */
    readonly deviceId: string
    /** 任务中心，用于进度与取消 */
    readonly taskCenter?: TaskCenter
    /** 可注入时钟 */
    readonly now?: () => number
    /**
     * 可注入哈希实现，默认主线程流式计算。
     *
     * 收到的 `path` 是已经复制到相册目录的临时副本（而非原文件），
     * 因此哈希结果与最终落盘字节严格一致，也不会因源文件被移动而失效。
     */
    readonly hash?: (path: string, signal?: AbortSignal) => Promise<string>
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
    /** 内容重复时的处理方式：skip 跳过（默认），rename 另存为带序号的新文件名 */
    readonly onDuplicate?: 'skip' | 'rename'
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

/** 单项导入结果。 */
export interface ImportItemResult {
    /** 源路径 */
    readonly sourcePath: string
    /** 结果状态 */
    readonly status: 'imported' | 'duplicated' | 'failed' | 'skipped'
    /** 写入的资产序号 */
    readonly seq?: number
    /** 失败原因 */
    readonly error?: string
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

/**
 * 写入导入任务行（不存在时创建）。
 *
 * @param database 应用数据库
 * @param taskId 任务 ID
 * @param albumId 相册 ID
 * @param sourceRoot 源目录
 * @param now 当前时间
 * @returns 无
 */
function ensureTaskRow(
    database: AppDatabase,
    taskId: string,
    albumId: string,
    sourceRoot: string,
    now: number,
): void {
    database
        .prepare(
            `INSERT OR IGNORE INTO import_tasks (id, album_id, source_type, source_root,
                options_json, status, total, processed, imported, duplicated, failed, created_at)
             VALUES (?, ?, 'folder', ?, '{}', 'pending', 0, 0, 0, 0, 0, ?)`,
        )
        .run(taskId, albumId, sourceRoot, now)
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
            params.push(value)
        }
    }
    if (columns.length === 0) {
        return
    }
    database
        .prepare(`UPDATE import_tasks SET ${columns.join(', ')} WHERE id = ?`)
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
    const placeholders = unique.map(() => '?').join(', ')
    const rows = database
        .prepare(`SELECT name FROM global_tags WHERE id IN (${placeholders}) ORDER BY name_key ASC`)
        .all(...unique) as unknown as { name: string }[]
    return rows.map((row) => row.name)
}

/**
 * 为相册内的重名文件生成一个可用文件名。
 *
 * 只在「重复也保留」模式下使用：内容相同也要各自留档时，用 `name (2).ext` 区分。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param filename 原始文件名
 * @returns 相册内未被占用的文件名
 */
function uniqueFilename(database: AppDatabase, albumId: string, filename: string): string {
    const dot = filename.lastIndexOf('.')
    const base = dot > 0 ? filename.slice(0, dot) : filename
    const ext = dot > 0 ? filename.slice(dot) : ''
    const exists = database.prepare(
        `SELECT 1 FROM assets WHERE album_id = ? AND filename = ? AND deleted_at IS NULL LIMIT 1`,
    )
    let candidate = filename
    let index = 2
    while (exists.get(albumId, candidate) !== undefined) {
        candidate = `${base} (${String(index)})${ext}`
        index += 1
    }
    return candidate
}

/**
 * 判断相册中是否已存在相同 SHA-256 的资产。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param sha256 文件摘要
 * @returns 已存在资产的序号，不存在返回 null
 */
function findDuplicate(
    database: AppDatabase,
    albumId: string,
    sha256: string,
): { seq: number } | null {
    const row = database
        .prepare(
            `SELECT seq FROM assets
             WHERE album_id = ? AND sha256 = ? AND deleted_at IS NULL LIMIT 1`,
        )
        .get(albumId, sha256) as { seq: number } | undefined
    return row ?? null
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
                insert.run(taskId, file.path, file.size, now)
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
    const { database, dataDir, mediaRoot, albumId, deviceId } = dependencies
    const nowFn = dependencies.now ?? Date.now
    const taskId = options.taskId ?? randomBytes(8).toString('hex')
    const startedAt = nowFn()
    ensureTaskRow(database, taskId, albumId, options.sourceRoot, startedAt)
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

    try {
        // 锁冲突也要走统一收尾，否则任务会永远停在 running。
        acquireAlbumLock(database, albumId, {
            kind: 'import',
            taskId,
            pid: process.pid,
            now: startedAt,
        })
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
        total = files.length
        await registerItems(database, taskId, files, nowFn())
        updateTaskRow(database, taskId, { total })
        taskCenter?.progress(taskId, 0, total)

        const profile = await probeIoProfile(options.sourceRoot, files)
        const concurrency = Math.max(
            1,
            Math.min(dependencies.ioConcurrency ?? profile.concurrency, Math.max(1, files.length)),
        )

        const maxRow = database
            .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM assets WHERE album_id = ?')
            .get(albumId) as { max_seq: number }
        let maxAssetSeq = maxRow.max_seq

        // 一次性预留整批序号：写入 sequence.json 的次数从「每张一次」降为「每批一次」。
        // 取消/失败留下的空洞是设计允许的；maxAssetSeq 保证恢复时不与已有资产冲突。
        const reservation =
            files.length > 0
                ? await allocateSequence(dataDir, files.length, {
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
        const hasher = dependencies.hash ?? hashFile
        /** 自动标签的显示名；每个资产入库后追加，跳过与失败的条目不受影响。 */
        const autoTagNames = readAutoTagNames(database, options.autoTagIds ?? [])
        /** 重复内容是否另存为新文件。 */
        const keepDuplicates = options.onDuplicate === 'rename'

        let cursor = 0
        let stopped = false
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
                    // 先在锁外完成「复制 → 哈希 → 尺寸探测」，把最慢的磁盘 IO 并行起来；
                    // 写锁内只保留去重检查、原子改名与登记，临界区缩到毫秒级。
                    let sha256 = ''
                    let takenAt: number | null = null
                    let width = 0
                    let height = 0
                    // 临时文件名独立于序号，避免占用的序号在去重时被白扔掉。
                    const scratchDir = join(dataDir, 'tmp')
                    await mkdir(scratchDir, { recursive: true })
                    preparedPath = join(scratchDir, `${randomBytes(8).toString('hex')}.${file.ext}`)
                    await copyFile(file.path, preparedPath)
                    ;[sha256, takenAt] = await Promise.all([
                        // 哈希对象是已复制到相册目录的副本，与最终落盘字节完全一致。
                        hasher(preparedPath, options.signal),
                        file.kind === 'image'
                            ? probeTakenAt(preparedPath).catch(() => null)
                            : Promise.resolve(null),
                    ])
                    if (file.kind === 'image') {
                        const basic = probeImageSize(preparedPath)
                        width = basic?.width ?? 0
                        height = basic?.height ?? 0
                    }
                    const copiedPath = preparedPath
                    const outcome = await withWriteLock(async () => {
                        const duplicate = keepDuplicates
                            ? null
                            : findDuplicate(database, albumId, sha256)
                        if (duplicate) {
                            await rm(copiedPath, { force: true })
                            preparedPath = null
                            markItem.run(
                                'duplicated',
                                sha256,
                                duplicate.seq,
                                null,
                                nowFn(),
                                taskId,
                                file.path,
                            )
                            return { kind: 'duplicated' as const, seq: duplicate.seq }
                        }
                        // 序号在写锁内领取：并发 worker 共享同一个计数器，锁外领取会抢号。
                        const seq = takeSeq()
                        const written = await writeAsset({
                            database,
                            albumId,
                            dataDir,
                            mediaRoot,
                            sourcePath: file.path,
                            // 入库保留原始文件名，磁盘同名时由写入器追加序号后缀。
                            // 保留重复时改名，避免相册里出现两条同名记录。
                            filename: keepDuplicates
                                ? uniqueFilename(database, albumId, basename(file.path))
                                : basename(file.path),
                            ext: file.ext,
                            mime: file.mime,
                            kind: file.kind,
                            size: file.size,
                            sha256,
                            originDevice: deviceId,
                            maxAssetSeq,
                            takenAt,
                            width,
                            height,
                            seq,
                            preparedPath: copiedPath,
                            now: nowFn(),
                        })
                        preparedPath = null
                        maxAssetSeq = Math.max(maxAssetSeq, written.seq)
                        if (autoTagNames.length > 0) {
                            mergeAssetTags(database, albumId, written.seq, autoTagNames)
                        }
                        markItem.run(
                            'imported',
                            sha256,
                            written.seq,
                            null,
                            nowFn(),
                            taskId,
                            file.path,
                        )
                        return { kind: 'imported' as const, seq: written.seq }
                    })
                    // 文件已经进了这个相册：散装相册里的同路径记录自动解绑。
                    unbindAdoptedLoose(database, file.path)
                    if (outcome.kind === 'duplicated') {
                        duplicated += 1
                    } else {
                        imported += 1
                        importedSeqs.push(outcome.seq)
                        // 入库即回调，供调用方立刻排队分析；回调异常不得影响导入本身。
                        try {
                            options.onImported?.([outcome.seq])
                        } catch {
                            // 回调由调用方实现，异常一律忽略。
                        }
                    }
                } catch (error) {
                    failed += 1
                    if (preparedPath !== null) {
                        await rm(preparedPath, { force: true }).catch(() => undefined)
                    }
                    const message = error instanceof Error ? error.message : '未知错误'
                    markItem.run(
                        'failed',
                        null,
                        null,
                        message.slice(0, 500),
                        nowFn(),
                        taskId,
                        file.path,
                    )
                }
                taskCenter?.progress(taskId, processed, total)
            }
        }

        await Promise.all(
            Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, () =>
                ingestWorker(),
            ),
        )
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
        releaseAlbumLock(database, albumId, taskId)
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
