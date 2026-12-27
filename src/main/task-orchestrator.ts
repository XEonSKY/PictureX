import { join, resolve } from 'node:path'
import type { TaskSummary } from '../renderer/contracts'
import type { EngineLogger } from './kernel'
import { getOrCreateMachineId } from './data/id'
import { collectImportedSeqs, runImport } from './data/import'
import type { ComputePoolLike, TaskCenter } from './data/jobs'
import { analyzeAssets, countPendingAnalysis } from './data/media'
import { readAlbumSyncState, openAlbumPackage, writeAlbumSyncMeta } from './data/album'
import { getAlbumRecord } from './data/album/registry'
import { openAlbumStore } from './data/album/album-store'
import type { ConfigStore } from './service'
import type { AppDatabase } from './data/database'

/**
 * 任务编排依赖：由 `createEngine` 注入并持有生命周期的资源。
 *
 * `closing` 用函数读取而非快照：关闭阶段把它置真后，进行中的导入流水线据此停止收尾。
 */
export interface TaskOrchestratorDeps {
    readonly database: AppDatabase
    readonly taskCenter: TaskCenter
    readonly logger: EngineLogger
    readonly settingsStore: ConfigStore
    readonly dataDir: string
    readonly mediaCacheRoot: string
    readonly analyzePool: ComputePoolLike
    readonly hashPool: ComputePoolLike
    readonly isClosing: () => boolean
}

/**
 * 任务编排结果：导入、分析、预热与后台收敛的执行入口。
 *
 * 每个入口只负责启动后台执行并通过 `taskCenter` 汇报进度与终态；
 * 路由与生命周期回调持有这些函数，不感知内部实现。
 */
export interface TaskOrchestrator {
    refreshAlbumCounts(albumId: number, albumRoot: string): void
    launchAnalysis(task: TaskSummary): void
    launchImport(
        taskId: string,
        albumId: number,
        sourceRoot: string,
        sources?: readonly string[],
        importOptions?: {
            onDuplicate?: 'auto' | 'overwrite' | 'skip' | 'coexist'
            autoTagIds?: readonly string[]
        },
    ): void
    /** 等待在途流水线收敛后再关库（ENG-01）；返回是否在超时前全部收敛。 */
    drainInFlight(timeoutMs: number): Promise<boolean>
}

/**
 * 创建任务编排器：把共享资源与配置显式注入，避免巨型闭包隐式捕获。
 *
 * @param deps 编排依赖
 * @returns 任务执行入口集合
 */
export function createTaskOrchestrator(deps: TaskOrchestratorDeps): TaskOrchestrator {
    const {
        database,
        taskCenter,
        logger,
        dataDir,
        mediaCacheRoot,
        analyzePool,
        hashPool,
        isClosing,
    } = deps

    /**
     * 在途后台流水线（导入 / 分析 / 索引）的 Promise 登记表。
     *
     * 引擎关闭必须等在途写库收敛后再关库：否则 `runImport` 的 `withWriteLock` /
     * `flushPendingWrites` 还在跑就 `database.close()`，已落盘媒体会变成孤儿文件、
     * `import_items` 停在 imported（ENG-01）。每条 fire-and-forget 链用 {@link track} 登记。
     */
    const inFlight = new Set<Promise<void>>()

    /**
     * 登记一条 fire-and-forget 流水线，使其在 {@link drainInFlight} 时被等待。
     *
     * @param runner 流水线 Promise；其成功与失败都视为已收敛
     * @returns 无
     */
    function track(runner: Promise<unknown>): void {
        const settled = runner.then(
            () => undefined,
            () => undefined,
        )
        inFlight.add(settled)
        void settled.finally(() => {
            inFlight.delete(settled)
        })
    }

    /**
     * 等待在途流水线收敛；超过 `timeoutMs` 仍未结束的不再无限阻塞退出（取消信号已置）。
     *
     * @param timeoutMs 最长等待毫秒
     * @returns 全部结束或超时后兑现
     */
    async function drainInFlight(timeoutMs: number): Promise<boolean> {
        if (inFlight.size === 0) {
            return true
        }
        const pending = [...inFlight]
        let timer: ReturnType<typeof setTimeout> | null = null
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), timeoutMs)
            timer.unref?.()
        })
        const result = await Promise.race([
            Promise.allSettled(pending).then(() => 'drained' as const),
            timeout,
        ])
        if (timer !== null) {
            clearTimeout(timer)
        }
        return result === 'drained'
    }

    function refreshAlbumCounts(albumId: number, albumRoot: string): void {
        const record = getAlbumRecord(database, albumId)
        if (!record || record.type !== 'normal') {
            return
        }
        const dataDir = join(albumRoot, '.px')
        const store = openAlbumStore(database, albumId)
        const counts = {
            assets: store.countActiveFiles(),
            tags: store.listTags().length,
            max_seq: store.nextFileId() - 1,
        }
        // 计数与最大序号属于机器状态：写进 index.db.meta，不写 album.json。
        writeAlbumSyncMeta(dataDir, {
            includedSegments: readAlbumSyncState(dataDir).includedSegments,
            counts: { assets: counts.assets, tags: counts.tags, pixivLinks: 0 },
            maxAssetSeq: counts.max_seq,
        })
    }

    /**
     * 后台运行资产分析任务，在独立线程生成缩略图与 pHash。
     *
     * 处理范围按优先级取：任务负载里的序号快照 → 来源导入任务的入库记录 → 相册当前
     * 待分析资产。最后一级兜底让「取消 / 中断后重新开始」始终有效，即使导入任务
     * 记录已被清理也能补齐剩余资产。
     *
     * @param task 分析任务
     * @returns 无
     */
    function launchAnalysis(task: TaskSummary): void {
        const albumId = task.albumId
        if (!albumId) {
            taskCenter.fail(task.id, 'ANALYZE_FAILED')
            return
        }
        const payload = task.payload as { sourceTaskId?: unknown; seqs?: unknown } | null
        const payloadSeqs = Array.isArray(payload?.seqs)
            ? (payload.seqs as unknown[]).filter(
                  (value): value is number => typeof value === 'number',
              )
            : []
        const sourceTaskId =
            payload && typeof payload.sourceTaskId === 'string' ? payload.sourceTaskId : ''
        const seqs =
            payloadSeqs.length > 0
                ? payloadSeqs
                : sourceTaskId
                  ? collectImportedSeqs(database, sourceTaskId)
                  : []
        const albumRow = getAlbumRecord(database, albumId)
        const pending =
            seqs.length > 0 ? seqs.length : countPendingAnalysis(database, albumId, mediaCacheRoot)
        if (pending === 0 || !albumRow || !albumRow.path) {
            taskCenter.start(task.id)
            taskCenter.complete(task.id, { analyzed: 0, failed: 0, remaining: 0 })
            return
        }
        taskCenter.start(task.id)
        const signal = taskCenter.signal(task.id)
        track(
            analyzeAssets({
                database,
                cacheRoot: mediaCacheRoot,
                mediaRoot: resolve(albumRow.path),
                albumId,
                // 空序号交给分析任务自行按相册待分析状态取行，避免一次拉满整册 ID。
                seqs: seqs.length > 0 ? seqs : undefined,
                pool: analyzePool,
                taskCenter,
                taskId: task.id,
                signal,
                // 相册侧缩略图写失败只告警一次，走引擎日志而不是散落的 console。
                logger,
            })
                .then((summary) => {
                    if (summary.cancelled) {
                        taskCenter.cancel(task.id)
                    } else if (summary.failed > 0) {
                        taskCenter.fail(task.id, 'ANALYZE_PARTIAL')
                    } else {
                        taskCenter.complete(task.id, {
                            ...summary,
                            remaining: countPendingAnalysis(database, albumId),
                        })
                    }
                })
                .catch((error: unknown) => {
                    logger.error(
                        'Asset analysis failed',
                        error instanceof Error ? error.message : error,
                    )
                    taskCenter.fail(task.id, 'ANALYZE_FAILED')
                }),
        )
    }

    /**
     * 后台运行导入，并在入库的同时进行资产分析。
     *
     * 分析任务在首次入库时才懒创建：每成功入库一张就把它放进待分析队列，单个消费循环
     * 批次取出交给 `analyzeAssets`（进度由本函数汇总），因此缩略图与 pHash 不必等整批
     * 扫描结束；纯重复导入不会留下空的分析任务记录。导入被取消时同步取消分析任务并
     * 停止消费；导入结束后消费完队列再收尾。
     *
     * @param taskId 导入任务 ID
     * @param albumId 相册 ID
     * @param sourceRoot 主源（目录或单个文件）
     * @param sources 额外的源（文件或目录）
     * @returns 无
     */
    function launchImport(
        taskId: string,
        albumId: number,
        sourceRoot: string,
        sources: readonly string[] = [],
        importOptions: {
            onDuplicate?: 'auto' | 'overwrite' | 'skip' | 'coexist'
            autoTagIds?: readonly string[]
        } = {},
    ): void {
        const row = getAlbumRecord(database, albumId)
        if (!row || !row.path || row.type === 'link') {
            taskCenter.fail(taskId, 'IMPORT_FAILED')
            return
        }
        let album: ReturnType<typeof openAlbumPackage>
        let deviceId: string
        try {
            album = openAlbumPackage(row.path)
            deviceId = getOrCreateMachineId(dataDir)
        } catch (error) {
            logger.error(
                'Import failed before start',
                error instanceof Error ? error.message : error,
            )
            taskCenter.fail(taskId, 'IMPORT_FAILED')
            return
        }

        /** 分析任务 ID；首次入库时才懒创建，纯重复导入不会留下空任务记录。 */
        let analyzeTaskId: string | null = null
        /** 分析任务取消信号，创建后一直复用。 */
        let analyzeSignal: AbortSignal | null = null

        /**
         * 懒创建并启动分析任务，之后复用同一 ID。
         *
         * @returns 分析任务 ID
         */
        const ensureAnalyzeTask = (): string | null => {
            if (analyzeTaskId) {
                return analyzeTaskId
            }
            const existing = taskCenter
                .list({ albumId, limit: 50 })
                .items.some(
                    (item) =>
                        item.type === 'analyze' &&
                        (item.status === 'pending' ||
                            item.status === 'running' ||
                            item.status === 'paused'),
                )
            if (existing) {
                // 同相册已有分析任务（尤其暂停中）时不能再起一条并行流水线；
                // 新入库资产保持待分析，由已有任务继续或用户恢复后统一补齐。
                analysisStopped = true
                wake()
                return null
            }
            const task = taskCenter.create({
                type: 'analyze',
                albumId,
                payload: { sourceTaskId: taskId, source: 'import-stream' },
            })
            taskCenter.start(task.id)
            analyzeTaskId = task.id
            analyzeSignal = taskCenter.signal(task.id)
            return task.id
        }

        /** 待分析序号队列。 */
        const queue: number[] = []
        /** 已汇总的分析进度。 */
        const progress = { done: 0, failed: 0, total: 0 }
        /** 导入是否已经结束（含取消与失败）。 */
        let importFinished = false
        /** 消费循环是否已停止。 */
        let analysisStopped = false
        /** 等待新序号的唤醒队列：允许多个等待者，避免后登记的覆盖前一个导致丢唤醒。 */
        const wakeConsumers: (() => void)[] = []

        /**
         * 唤醒等待新序号的消费循环。
         *
         * @returns 无
         */
        const wake = (): void => {
            const consumers = wakeConsumers.splice(0)
            for (const resume of consumers) {
                resume()
            }
        }

        /**
         * 等待下一个批次；用 Promise 挂起而不是定时轮询，避免空转。
         *
         * @returns 被唤醒后 resolve
         */
        const waitForWork = (): Promise<void> =>
            new Promise<void>((resolve) => {
                wakeConsumers.push(resolve)
            })

        // 暂停或取消导入都不影响消费循环自己的暂停检查：批次内部仍响应 waitIfPaused 与取消信号。
        const consumer = (async (): Promise<void> => {
            while (!analysisStopped) {
                if (queue.length === 0) {
                    if (importFinished) {
                        return
                    }
                    await waitForWork()
                    continue
                }
                const batch = queue.splice(0, queue.length)
                const taskIdInUse = analyzeTaskId
                const signalInUse = analyzeSignal
                if (!taskIdInUse || !signalInUse) {
                    // 队列有货而任务缺失属于内部状态异常，直接停止避免空转。
                    queue.length = 0
                    return
                }
                const summary = await analyzeAssets({
                    database,
                    cacheRoot: mediaCacheRoot,
                    mediaRoot: album.mediaRootPath,
                    albumId,
                    seqs: batch,
                    pool: analyzePool,
                    taskCenter,
                    taskId: taskIdInUse,
                    signal: signalInUse,
                    reportProgress: false,
                    logger,
                })
                if (summary.cancelled) {
                    // 分析任务被取消（用户操作或导入取消）：停止消费，剩余序号不再处理。
                    analysisStopped = true
                    queue.length = 0
                    taskCenter.cancel(taskIdInUse)
                    return
                }
                progress.total += batch.length
                progress.done += summary.analyzed + summary.failed
                progress.failed += summary.failed
                taskCenter.progress(taskIdInUse, progress.done, progress.total)
            }
        })().catch((error: unknown) => {
            logger.error(
                'Asset analysis failed during import',
                error instanceof Error ? error.message : error,
            )
            analysisStopped = true
            queue.length = 0
            if (analyzeTaskId) {
                taskCenter.fail(analyzeTaskId, 'ANALYZE_FAILED')
            }
        })

        /** 停止消费并等待消费循环退出。 */
        const stopConsumer = async (): Promise<void> => {
            analysisStopped = true
            queue.length = 0
            importFinished = true
            wake()
            await consumer
        }

        track(
            runImport(
                {
                    database,
                    dataDir: album.dataDir,
                    mediaRoot: album.mediaRootPath,
                    albumId,
                    deviceId,
                    taskCenter,
                    // 复制与哈希同一遍完成：临时文件直接写在目标相册根目录，不再经 .px 中转。
                    // 透传取消信号：此前丢弃 signal，取消导入后哈希池仍满载运行（ENG-08）。
                    copyAndHash: (sourcePath, destinationPath, signal) =>
                        hashPool.run<string>(
                            { kind: 'hash', payload: { path: sourcePath, destinationPath } },
                            signal,
                        ),
                },
                {
                    sourceRoot,
                    sources,
                    taskId,
                    onDuplicate: importOptions.onDuplicate ?? 'auto',
                    autoTagIds: importOptions.autoTagIds ?? [],
                    onImported: (seqs) => {
                        if (analysisStopped || seqs.length === 0) {
                            return
                        }
                        // 首次入库才创建分析任务，保证 startedAt 落在导入运行期间。
                        if (ensureAnalyzeTask() === null) {
                            return
                        }
                        queue.push(...seqs)
                        wake()
                    },
                },
            )
                .then(async (summary) => {
                    if (isClosing()) {
                        analysisStopped = true
                        queue.length = 0
                        importFinished = true
                        if (analyzeTaskId) {
                            taskCenter.cancel(analyzeTaskId)
                        }
                        wake()
                        await consumer.catch(() => undefined)
                        return
                    }
                    refreshAlbumCounts(albumId, album.root)
                    if (summary.cancelled) {
                        // 取消导入时同步取消分析任务：已入库资产留给「开始分析」按待分析状态续跑。
                        analysisStopped = true
                        queue.length = 0
                        if (analyzeTaskId) {
                            taskCenter.cancel(analyzeTaskId)
                        }
                    }
                    importFinished = true
                    wake()
                    await consumer
                    if (summary.cancelled || !analyzeTaskId) {
                        return
                    }
                    if (progress.failed > 0) {
                        taskCenter.fail(analyzeTaskId, 'ANALYZE_PARTIAL')
                    } else {
                        taskCenter.complete(analyzeTaskId, {
                            analyzed: progress.done,
                            failed: progress.failed,
                            remaining: countPendingAnalysis(database, albumId),
                        })
                    }
                })
                .catch(async (error: unknown) => {
                    if (isClosing()) {
                        analysisStopped = true
                        queue.length = 0
                        importFinished = true
                        if (analyzeTaskId) {
                            taskCenter.cancel(analyzeTaskId)
                        }
                        wake()
                        await consumer.catch(() => undefined)
                        return
                    }
                    logger.error('Import failed', error instanceof Error ? error.message : error)
                    await stopConsumer()
                    if (analyzeTaskId) {
                        taskCenter.cancel(analyzeTaskId)
                    }
                }),
        )
    }

    return {
        refreshAlbumCounts,
        launchAnalysis,
        launchImport,
        drainInFlight,
    }
}
