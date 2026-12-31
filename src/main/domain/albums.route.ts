import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { defaultAlbumRoot } from '../data/util/system-dir'
import { nowSeconds } from '../data/util/time'
import {
    AppError,
    createAlbumRoute,
    deleteAlbumRoute,
    deleteAlbumTagRoute,
    getAlbumInfoStatsRoute,
    listAlbumTagsRoute,
    listAlbumsRoute,
    updateAlbumTagRoute,
    setAlbumCoverRoute,
    setAlbumPixivModeRoute,
    updateAlbumRoute,
    linkExternalFileRoute,
    probeAlbumFolderRoute,
    rescanLinkedAlbumRoute,
    setAlbumKindRoute,
    verifyLinkedAlbumRoute,
    type TaskSummary,
} from '../../renderer/contracts'
import type { AlbumSummaryView } from '../kernel-read'
import {
    addIgnoredLinkedKeys,
    clearIgnoredLinkedKeys,
    linkFolder,
    readIgnoredLinkedKeys,
    unlinkMissingAssetsAsync,
} from '../data/album/linked'
import type { TaskCenter } from '../data/jobs'
import {
    bumpAlbumStoreRevision,
    closeAlbumStoreByPath,
    openAlbumStore,
} from '../data/album/album-store'
import {
    deleteAlbumRecord,
    findAlbumRecordByPath,
    getAlbumRecord,
    insertAlbumRecord,
    renameAlbumRecord,
    updateAlbumPath,
} from '../data/album/registry'
import {
    albumDataDirOf,
    backupAlbumPackageData,
    createAlbumPackage,
    isCompatibleAlbumPackage,
    renameAlbumData,
} from '../data/album/manifest'
import { writeAlbumMeta } from '../data/album/album-meta'
import { updateAlbumIndexJson } from '../data/album/index-json'
import { convertAlbumKind } from '../data/album/convert'
import { isLooseAlbum, linkLooseFile, unbindLooseAssets } from '../data/album/loose'
import { deleteAlbumDataAsync, type AppDatabase } from '../data/database'
import { deleteAlbumTag, renameAlbumTag } from '../data/tags/asset-tags'
import { type Router } from '../../renderer/contracts'
import { readAlbumInfoStats } from './album-info'
import { withAlbumRecordWriteLock } from '../data/locks'
import { invalidateMediaUrlCacheForAsset } from '../asset-rows'
import type { QueryPool } from '../query/query-pool'

/** 相册列表排序键。 */
type AlbumSortKey = 'updated' | 'name' | 'created' | 'assets'

/** 相册路由依赖。 */
export interface AlbumRouteDeps {
    database: AppDatabase
    /** 同进程只读查询 worker 池 */
    queryPool: QueryPool
    taskCenter: TaskCenter
    launchAnalysis: (task: TaskSummary) => void
    mediaSecret: string
    options: { dataDir: string }
    libraryEvents: {
        albumDeleted: (albumId: number) => void
        albumUnlinked: (albumId: number) => void
        albumUpdated: (albumId: number) => void
    }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    readAlbumSummary: (albumId: number) => AlbumSummaryView
    linkedStatusOf: (
        albumId: number,
        kind: string,
        rootPath: string,
        stored: string,
    ) => AlbumSummaryView['status']
    backfillLooseThumbs: (albumId: number) => void
    unreadableLinkedAlbums: Set<number>
    decodeAlbumCursor: (
        cursor: string,
        sort: AlbumSortKey,
    ) => { value: string | number; id: number } | null
    escapeLike: (value: string) => string
}

/**
 * 注册相册增删改查、关联目录与相册标签路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerAlbumRoutes(router: Router, deps: AlbumRouteDeps): void {
    const {
        database,
        taskCenter,
        launchAnalysis,
        options,
        logger,
        libraryEvents,
        readAlbumSummary,
        backfillLooseThumbs,
        unreadableLinkedAlbums,
        decodeAlbumCursor,
        queryPool,
    } = deps

    /**
     * 为新登记或变更的相册资产启动后台分析，补齐尺寸并生成缩略图。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    function scheduleAlbumAnalysis(albumId: number): void {
        const active = taskCenter
            .list({ albumId, limit: 50 })
            .items.find(
                (item) =>
                    item.type === 'analyze' &&
                    (item.status === 'pending' ||
                        item.status === 'running' ||
                        item.status === 'paused'),
            )
        if (active) {
            return
        }
        const task = taskCenter.create({
            type: 'analyze',
            albumId,
            payload: { source: 'scan' },
        })
        launchAnalysis(task)
    }

    /**
     * 在用户指定目录创建普通相册：旧 `.px` 先备份改名，再原地建立当前结构并登记已有媒体。
     *
     * @param name 相册名称
     * @param target 相册媒体根目录
     * @param now 当前时间戳（秒）
     * @returns 新相册摘要
     */
    async function createOwnedAlbumAt(
        name: string,
        target: string,
        now: number,
    ): Promise<AlbumSummaryView> {
        const albumId = insertAlbumRecord(database, { path: target, type: 'normal', name, now })
        const dataDir = albumDataDirOf(target)
        let backupPath: string | null = null
        let ownsDataDir = false
        try {
            backupPath = backupAlbumPackageData(target, String(now))
            ownsDataDir = true
            createAlbumPackage(target, { name, albumId, now })
            const scanned = await linkFolder({
                database,
                albumId,
                root: target,
                computeSha256: true,
            })
            if (scanned.added > 0 || scanned.modified > 0) {
                scheduleAlbumAnalysis(albumId)
            }
            logger.info('Album created', { albumId, backupPath })
            return readAlbumSummary(albumId)
        } catch (error) {
            if (ownsDataDir) {
                closeAlbumStoreByPath(join(dataDir, 'index.db'))
                rmSync(dataDir, { recursive: true, force: true })
                if (backupPath !== null && existsSync(backupPath)) {
                    renameSync(backupPath, dataDir)
                }
            }
            deleteAlbumRecord(database, albumId)
            throw error
        }
    }

    router.on(getAlbumInfoStatsRoute, (ctx) =>
        readAlbumInfoStats(database, ctx.params.albumId, options.dataDir),
    )

    router.on(listAlbumsRoute, (ctx) => {
        const limit = ctx.query.limit
        const sort: AlbumSortKey = ctx.query.sort ?? 'updated'
        const ascending = (ctx.query.direction ?? (sort === 'name' ? 'asc' : 'desc')) === 'asc'
        const cursor = ctx.query.cursor ? decodeAlbumCursor(ctx.query.cursor, sort) : null
        if (ctx.query.cursor && !cursor) {
            throw new AppError('BAD_REQUEST', '游标格式非法')
        }
        const search = (ctx.query.search ?? '').trim().toLowerCase()
        // 相册摘要聚合与排序属于粗粒度只读查询：交给同进程查询 worker。
        return queryPool.run('listAlbums', { limit, sort, ascending, cursor, search })
    })

    router.on(probeAlbumFolderRoute, (ctx) => {
        const target = resolve(ctx.body.rootPath)
        const stat = statSync(target, { throwIfNoEntry: false })
        const exists = stat?.isDirectory() ?? false
        const embedded = exists && existsSync(join(target, '.px'))
        const compatible = embedded ? isCompatibleAlbumPackage(target) : false
        const row = findAlbumRecordByPath(database, target)
        return {
            exists,
            embedded,
            compatible,
            registered: row !== undefined,
            name: row?.name ?? null,
        }
    })

    router.on(createAlbumRoute, async (ctx) => {
        const name = ctx.body.name.trim()
        if (ctx.body.mode === 'linked') {
            const raw = ctx.body.rootPath?.trim() ?? ''
            if (raw === '') {
                throw new AppError('BAD_REQUEST', '关联相册需要指定文件夹')
            }
            const target = resolve(raw)
            const stat = (() => {
                try {
                    return statSync(target)
                } catch {
                    return null
                }
            })()
            if (!stat || !stat.isDirectory()) {
                throw new AppError('NOT_FOUND', '文件夹不存在')
            }
            const registered = findAlbumRecordByPath(database, target)
            if (existsSync(join(target, '.px'))) {
                if (registered) {
                    throw new AppError('CONFLICT', '相册目录已登记')
                }
                // 已是当前数据结构的 `.px` 直接沿用，避免同结构也备份重建；
                // 旧结构或损坏数据才走原地备份后重建为普通相册。
                if (isCompatibleAlbumPackage(target)) {
                    const now = nowSeconds()
                    const albumId = insertAlbumRecord(database, {
                        path: target,
                        type: 'normal',
                        name,
                        now,
                    })
                    try {
                        updateAlbumIndexJson(join(target, '.px'), (current) => ({
                            ...current,
                            album_id: albumId,
                            name,
                            updatedAt: now,
                        }))
                    } catch (error) {
                        deleteAlbumRecord(database, albumId)
                        throw error
                    }
                    bumpAlbumStoreRevision(albumId)
                    logger.info('Album adopted from compatible package', { albumId })
                    return readAlbumSummary(albumId)
                }
                return createOwnedAlbumAt(name, target, nowSeconds())
            }
            const albumId = registered
                ? registered.album_id
                : insertAlbumRecord(database, { path: target, type: 'link', name })
            if (registered) {
                renameAlbumRecord(database, albumId, name)
            }
            try {
                const linked = await linkFolder({
                    database,
                    albumId,
                    root: target,
                })
                if (linked.added > 0 || linked.modified > 0) {
                    scheduleAlbumAnalysis(albumId)
                }
            } catch (error) {
                if (!registered) {
                    deleteAlbumRecord(database, albumId)
                }
                throw error
            }
            logger.info('Linked album ready', { albumId, root: target })
            return readAlbumSummary(albumId)
        }
        const now = nowSeconds()
        let target = ctx.body.rootPath?.trim() || ''
        if (target === '') {
            const placeholder = insertAlbumRecord(database, { path: '', type: 'normal', name, now })
            const baseName =
                name.replace(/[\\/:*?"<>|]/g, '_').trim() || `相册-${String(placeholder)}`
            let candidate = join(defaultAlbumRoot(options.dataDir), baseName)
            let suffix = 2
            while (existsSync(candidate) || findAlbumRecordByPath(database, candidate)) {
                candidate = join(
                    defaultAlbumRoot(options.dataDir),
                    `${baseName} (${String(suffix)})`,
                )
                suffix += 1
            }
            target = candidate
            updateAlbumPath(database, placeholder, target, now)
            try {
                createAlbumPackage(target, { name, albumId: placeholder, now })
            } catch (error) {
                deleteAlbumRecord(database, placeholder)
                throw error
            }
            logger.info('Album created', { albumId: placeholder })
            return readAlbumSummary(placeholder)
        }
        target = resolve(target)
        if (findAlbumRecordByPath(database, target)) {
            throw new AppError('CONFLICT', '相册目录已登记')
        }
        return createOwnedAlbumAt(name, target, now)
    })

    router.on(updateAlbumRoute, (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const name = ctx.body.name.trim()
        if (record.type === 'normal') {
            renameAlbumData(join(record.path, '.px'), name)
        }
        renameAlbumRecord(database, record.album_id, name)
        logger.info('Album renamed', { albumId: record.album_id })
        return readAlbumSummary(record.album_id)
    })

    router.on(setAlbumPixivModeRoute, (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        writeAlbumMeta(database, record.album_id, { pixivMode: ctx.body.enabled })
        libraryEvents.albumUpdated(record.album_id)
        logger.info('Pixiv mode toggled', { albumId: record.album_id, enabled: ctx.body.enabled })
        return readAlbumSummary(record.album_id)
    })

    const deletingAlbums = new Set<number>()
    const convertingAlbums = new Set<number>()

    router.on(deleteAlbumRoute, async (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (isLooseAlbum(record.type, record.path)) {
            throw new AppError('BAD_REQUEST', '全局相册不能删除')
        }
        if (convertingAlbums.has(record.album_id)) {
            throw new AppError('CONFLICT', '相册正在转换形态，请稍候')
        }
        const activeTasks = database
            .prepare(
                `SELECT COUNT(*) AS n FROM tasks
                 WHERE album_id = ? AND status IN ('pending', 'running', 'paused')`,
            )
            .get(record.album_id) as { n: number }
        if (activeTasks.n > 0) {
            throw new AppError('CONFLICT', '相册有进行中的任务，请先取消或等待其结束后再删除')
        }
        if (deletingAlbums.has(record.album_id)) {
            throw new AppError('CONFLICT', '相册正在移除中，请稍候')
        }
        deletingAlbums.add(record.album_id)
        try {
            const startedAt = Date.now()
            await deleteAlbumDataAsync(database, record.album_id)
            if (record.type === 'normal') {
                await rm(join(record.path, '.px'), { recursive: true, force: true }).catch(
                    (error: unknown) => {
                        logger.warn('Failed to remove album metadata directory', {
                            albumId: record.album_id,
                            error: error instanceof Error ? error.message : String(error),
                        })
                    },
                )
            }
            libraryEvents.albumDeleted(record.album_id)
            logger.info('Album removed', {
                albumId: record.album_id,
                elapsedMs: Date.now() - startedAt,
            })
            return { id: record.album_id }
        } finally {
            deletingAlbums.delete(record.album_id)
        }
    })

    router.on(linkExternalFileRoute, async (ctx) => {
        const filePath = resolve(ctx.body.path)
        const stat = (() => {
            try {
                return statSync(filePath)
            } catch {
                return null
            }
        })()
        if (!stat || !stat.isFile()) {
            throw new AppError('NOT_FOUND', '文件不存在')
        }
        const linked = await linkLooseFile({
            database,
            dataDir: options.dataDir,
            filePath,
        })
        return {
            albumId: linked.albumId,
            seq: linked.seq,
            filename: basename(filePath),
            created: linked.created,
        }
    })

    router.on(verifyLinkedAlbumRoute, async (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (record.type !== 'link') {
            return { removed: 0 }
        }
        if (isLooseAlbum(record.type, record.path)) {
            const removed = (await unbindLooseAssets(database, record.album_id)).removed
            backfillLooseThumbs(record.album_id)
            return { removed }
        }
        const result = await withAlbumRecordWriteLock(database, record.album_id, () =>
            unlinkMissingAssetsAsync(database, record.album_id, record.path, { force: true }),
        )
        if (result.removed > 0) {
            logger.info('Unlinked stale files from linked album', {
                albumId: record.album_id,
                removed: result.removed,
            })
            libraryEvents.albumUnlinked(record.album_id)
        }
        unreadableLinkedAlbums.delete(record.album_id)
        return { removed: result.removed }
    })

    router.on(rescanLinkedAlbumRoute, async (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (record.type !== 'link') {
            throw new AppError('BAD_REQUEST', '只有关联相册需要重新扫描')
        }
        if (isLooseAlbum(record.type, record.path)) {
            const removed = (await unbindLooseAssets(database, record.album_id)).removed
            backfillLooseThumbs(record.album_id)
            return { added: 0, removed, modified: 0 }
        }
        if (!existsSync(record.path)) {
            throw new AppError('NOT_FOUND', '源文件夹不存在')
        }
        const ignoredBefore = [...readIgnoredLinkedKeys(database, record.album_id)]
        clearIgnoredLinkedKeys(database, record.album_id)
        let scanned: {
            linked: Awaited<ReturnType<typeof linkFolder>>
            removed: Awaited<ReturnType<typeof unlinkMissingAssetsAsync>>
        }
        try {
            scanned = await withAlbumRecordWriteLock(database, record.album_id, async () => {
                const linked = await linkFolder({
                    database,
                    albumId: record.album_id,
                    root: record.path,
                })
                const removed = await unlinkMissingAssetsAsync(
                    database,
                    record.album_id,
                    record.path,
                )
                return { linked, removed }
            })
        } catch (error) {
            addIgnoredLinkedKeys(database, record.album_id, ignoredBefore)
            throw error
        }
        if (scanned.linked.added > 0 || scanned.linked.modified > 0) {
            scheduleAlbumAnalysis(record.album_id)
        }
        if (scanned.linked.modified > 0) {
            invalidateMediaUrlCacheForAsset(record.album_id)
        }
        if (scanned.removed.skipped) {
            unreadableLinkedAlbums.add(record.album_id)
        } else {
            unreadableLinkedAlbums.delete(record.album_id)
            if (scanned.removed.removed > 0) {
                libraryEvents.albumUnlinked(record.album_id)
            }
        }
        logger.info('Linked album rescanned', {
            albumId: record.album_id,
            added: scanned.linked.added,
            removed: scanned.removed.removed,
            modified: scanned.linked.modified,
            skipped: scanned.removed.skipped,
        })
        return {
            added: scanned.linked.added,
            removed: scanned.removed.removed,
            modified: scanned.linked.modified,
        }
    })

    router.on(setAlbumKindRoute, async (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const target = ctx.body.kind
        const current = record.type === 'link' ? 'linked' : 'owned'
        if (current === target) {
            return readAlbumSummary(record.album_id)
        }
        if (isLooseAlbum(record.type, record.path)) {
            throw new AppError('BAD_REQUEST', '全局相册不能转换形态')
        }
        if (deletingAlbums.has(record.album_id)) {
            throw new AppError('CONFLICT', '相册正在移除中，请稍候')
        }
        if (convertingAlbums.has(record.album_id)) {
            throw new AppError('CONFLICT', '相册正在转换形态，请稍候')
        }
        const activeTasks = database
            .prepare(
                `SELECT COUNT(*) AS n FROM tasks
                 WHERE album_id = ? AND status IN ('pending', 'running', 'paused')`,
            )
            .get(record.album_id) as { n: number }
        if (activeTasks.n > 0) {
            throw new AppError('CONFLICT', '相册有进行中的任务，请先取消或等待其结束后再转换')
        }
        convertingAlbums.add(record.album_id)
        try {
            const startedAt = Date.now()
            const result = await convertAlbumKind(database, record.album_id, target)
            if (result.changed) {
                unreadableLinkedAlbums.delete(record.album_id)
                libraryEvents.albumUpdated(record.album_id)
            }
            logger.info('Album kind converted', {
                albumId: record.album_id,
                from: result.from,
                to: result.to,
                assets: result.assets,
                elapsedMs: Date.now() - startedAt,
            })
            return readAlbumSummary(record.album_id)
        } finally {
            convertingAlbums.delete(record.album_id)
        }
    })

    router.on(setAlbumCoverRoute, (ctx) => {
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (ctx.body.seq !== null) {
            const asset = openAlbumStore(database, record.album_id).getFile(ctx.body.seq, false)
            if (!asset) {
                throw new AppError('NOT_FOUND', '文件不存在')
            }
        }
        writeAlbumMeta(database, record.album_id, { coverFileId: ctx.body.seq })
        libraryEvents.albumUpdated(record.album_id)
        return readAlbumSummary(record.album_id)
    })

    router.on(
        listAlbumTagsRoute,
        async (ctx) =>
            await queryPool.run('queryTags', {
                query: { ...ctx.query, albumId: ctx.params.albumId },
            }),
    )

    router.on(updateAlbumTagRoute, (ctx) => {
        try {
            const result = renameAlbumTag(
                database,
                ctx.params.albumId,
                ctx.params.tagId,
                ctx.body.displayName,
            )
            if (!result) {
                throw new AppError('NOT_FOUND', '标签不存在')
            }
            return result.tag
        } catch (error) {
            if (error instanceof RangeError) {
                throw new AppError('BAD_REQUEST', error.message)
            }
            throw error
        }
    })

    router.on(deleteAlbumTagRoute, (ctx) => {
        const result = deleteAlbumTag(database, ctx.params.albumId, ctx.params.tagId)
        if (!result) {
            throw new AppError('NOT_FOUND', '标签不存在')
        }
        return result
    })
}
