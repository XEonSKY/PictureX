import { existsSync, rmSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fromUnixSeconds, nowSeconds } from '../data/util/time'
import {
    AppError,
    createAlbumRoute,
    deleteAlbumRoute,
    deleteAlbumTagRoute,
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
} from '../../renderer/contracts'
import { buildMediaUrl, buildThumbUrls } from '../asset-rows'
import { albumCountColumns, albumCoverColumns, type AlbumSummaryView } from '../kernel-read'
import { type AlbumRow, type AlbumStatusValue } from '../asset-rows'
import { linkFolder, unlinkMissingAssetsAsync } from '../data/album/linked'
import { albumDataDirOf } from '../data/album'
import { detectLegacyAlbumPackage } from '../data/album/layout'
import { isLooseAlbum, linkLooseFile, looseRootPath, unbindLooseAssets } from '../data/album/loose'
import { deleteAlbumDataAsync, type AppDatabase } from '../data/database'
import {
    closeAlbumDatabase,
    createAlbumPackage,
    openAlbumData,
    probeAlbumCapabilities,
    renameAlbumData,
    resolveAlbumStatus,
    saveAlbumCapabilities,
    saveAlbumStatus,
    syncAlbumAssets,
    syncAlbumMeta,
    syncAlbumTags,
} from '../data/album'
import { generateAlbumId, getOrCreateMachineId } from '../data/id'
import { deleteAlbumTag, renameAlbumTag } from '../data/tags/asset-tags'
import { queryTags } from '../data/tags/query'
import { withAlbumWriteLock } from '../data/locks'
import { type Router } from '../../renderer/contracts'

/** 相册列表排序键。 */
type AlbumSortKey = 'updated' | 'name' | 'created' | 'assets'

/** 相册列表查询行：在基础相册行上追加游标所需的辅助列。 */
interface AlbumListRow extends AlbumRow {
    row_key?: number
}

/**
 * 相册增删改查、关联目录与相册标签路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface AlbumRouteDeps {
    database: AppDatabase
    mediaSecret: string
    options: { dataDir: string }
    /**
     * 核心写操作对渲染层与内置模块的显式回调；取代原全局事件总线。
     *
     * 载荷只传相册 ID，不再传数据库句柄。
     */
    libraryEvents: {
        albumDeleted: (albumId: string) => void
        albumUnlinked: (albumId: string) => void
        albumUpdated: (albumId: string) => void
    }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    readAlbumSummary: (albumId: string) => AlbumSummaryView
    readAlbumCounts: () => Map<string, { assets: number; images: number; videos: number }>
    linkedStatusOf: (
        albumId: string,
        kind: string,
        rootPath: string,
        stored: string,
    ) => AlbumStatusValue
    createLinkedAlbum: (body: { name: string; rootPath?: string }) => Promise<AlbumSummaryView>
    backfillLooseThumbs: (albumId: string) => void
    unreadableLinkedAlbums: Set<string>
    decodeAlbumCursor: (
        cursor: string,
        sort: AlbumSortKey,
    ) => { value: string | number; id: string } | null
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
        mediaSecret,
        options,
        logger,
        libraryEvents,
        readAlbumSummary,
        readAlbumCounts,
        linkedStatusOf,
        createLinkedAlbum,
        backfillLooseThumbs,
        unreadableLinkedAlbums,
        decodeAlbumCursor,
        escapeLike,
    } = deps

    /**
     * 旧布局探测缓存：每行一次同步磁盘探测会拖慢相册列表，目录结构变化很少，
     * 用短 TTL 缓存即可避免每次翻页重复 stat；升级后最多等待一个 TTL 即恢复。
     */
    const legacyProbeTtlMs = 60_000
    const legacyProbeCache = new Map<string, { at: number; value: boolean }>()
    const probeLegacyPackage = (dataDir: string): boolean => {
        const now = Date.now()
        const cached = legacyProbeCache.get(dataDir)
        if (cached && now - cached.at < legacyProbeTtlMs) {
            return cached.value
        }
        const value = detectLegacyAlbumPackage(dataDir)
        legacyProbeCache.set(dataDir, { at: now, value })
        if (legacyProbeCache.size > 512) {
            const oldest = legacyProbeCache.keys().next().value
            if (oldest !== undefined) {
                legacyProbeCache.delete(oldest)
            }
        }
        return value
    }

    router.on(listAlbumsRoute, (ctx) => {
        const limit = ctx.query.limit
        // 未指定排序时保持历史行为：按最近更新倒序。
        const sort: AlbumSortKey = ctx.query.sort ?? 'updated'
        const ascending = (ctx.query.direction ?? (sort === 'name' ? 'asc' : 'desc')) === 'asc'
        const cursor = ctx.query.cursor ? decodeAlbumCursor(ctx.query.cursor, sort) : null
        if (ctx.query.cursor && !cursor) {
            throw new AppError('BAD_REQUEST', '游标格式非法')
        }

        // 只有按资产数排序时才需要 SQL 聚合；其它排序走短 TTL 缓存，避免每次翻页全表分组。
        const useCountJoin = sort === 'assets'
        const countsJoin = useCountJoin
            ? `LEFT JOIN (
                SELECT album_id, ${albumCountColumns}
                FROM assets INDEXED BY assets_album_kind_idx
                WHERE deleted_at IS NULL GROUP BY album_id
            ) c ON c.album_id = a.id`
            : ''
        const counts = useCountJoin ? null : readAlbumCounts()
        const selectColumns = `a.rowid AS row_key,
            a.id, a.name, a.status, a.pixiv_mode, a.kind, a.root_path,
            COALESCE(a.last_synced_at, a.last_opened_at, 0) AS updated_at,
            ${useCountJoin ? 'COALESCE(c.asset_count, 0)' : '0'} AS asset_count,
            ${useCountJoin ? 'COALESCE(c.image_count, 0)' : '0'} AS image_count,
            ${useCountJoin ? 'COALESCE(c.video_count, 0)' : '0'} AS video_count,
            ${albumCoverColumns}`
        /** 各排序键的 SQL 表达式；与游标值一一对应。 */
        const sortExpressions: Record<AlbumSortKey, string> = {
            updated: 'COALESCE(a.last_synced_at, a.last_opened_at, 0)',
            name: 'a.name COLLATE NOCASE',
            created: 'a.rowid',
            assets: 'COALESCE(c.asset_count, 0)',
        }
        const sortExpression = sortExpressions[sort]
        const direction = ascending ? 'ASC' : 'DESC'
        const comparison = ascending ? '>' : '<'
        const filters: string[] = []
        const params: (string | number)[] = []
        if (ctx.query.search) {
            filters.push("a.name LIKE ? ESCAPE '\\'")
            params.push(`%${escapeLike(ctx.query.search)}%`)
        }
        // 内置「全局相册」置顶：未检索时固定排在首页，其余相册仍按所选排序键分页。
        // 置顶项从各页查询中排除，否则翻页到它所在的排序位置时会重复出现。
        const pinnedLoose = ctx.query.search
            ? null
            : (database
                  .prepare('SELECT id FROM albums WHERE kind = ? AND root_path = ?')
                  .get('linked', looseRootPath) as { id: string } | undefined)
        if (pinnedLoose) {
            filters.push('a.id <> ?')
            params.push(pinnedLoose.id)
        }
        const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : ''
        // 游标条件与排序表达式同源，名称排序也能按字符串安全续页。
        const cursorFilter = cursor
            ? `${filters.length > 0 ? 'AND' : 'WHERE'} (${sortExpression} ${comparison} ?
                    OR (${sortExpression} = ? AND a.id ${comparison} ?))`
            : ''
        const sql = `SELECT ${selectColumns} FROM albums a
            ${countsJoin}
            ${where} ${cursorFilter}
            ORDER BY ${sortExpression} ${direction}, a.id ${direction} LIMIT ?`
        const args: (string | number)[] = cursor
            ? [...params, cursor.value, cursor.value, cursor.id, limit + 1]
            : [...params, limit + 1]
        const rows = database.prepare(sql).all(...args) as unknown as AlbumListRow[]

        /**
         * 读取一行的排序值，用于生成 nextCursor。
         *
         * @param row 相册列表行
         * @returns 排序值
         */
        const sortValueOf = (row: AlbumListRow): number | string => {
            if (sort === 'name') {
                return row.name
            }
            if (sort === 'assets') {
                return row.asset_count
            }
            if (sort === 'created') {
                return row.row_key ?? 0
            }
            return row.updated_at
        }
        const page = rows.slice(0, limit)
        const last = page[page.length - 1]
        const items: AlbumSummaryView[] = page.map((row) => {
            const extra = counts?.get(row.id)
            const statusReason =
                row.kind === 'owned' &&
                row.root_path.length > 0 &&
                probeLegacyPackage(albumDataDirOf(row.root_path))
                    ? ('legacy-layout' as const)
                    : undefined
            return {
                id: row.id,
                name: row.name,
                assetCount: useCountJoin ? row.asset_count : (extra?.assets ?? 0),
                imageCount: useCountJoin ? row.image_count : (extra?.images ?? 0),
                videoCount: useCountJoin ? row.video_count : (extra?.videos ?? 0),
                coverAssetId: row.cover_asset_id,
                coverSeq: row.cover_seq,
                coverUrl:
                    row.cover_seq === null
                        ? null
                        : buildMediaUrl(mediaSecret, row.id, row.cover_seq, 'thumb'),
                coverUrls:
                    row.cover_seq === null
                        ? null
                        : buildThumbUrls(mediaSecret, row.id, row.cover_seq),
                updatedAt: fromUnixSeconds(row.updated_at),
                // 命中 0.1.0 旧布局：标记离线并附原因，UI 据此提示「需先用 0.2.0 升级」；不改磁盘。
                status:
                    statusReason === 'legacy-layout'
                        ? 'offline'
                        : linkedStatusOf(row.id, row.kind, row.root_path, row.status),
                ...(statusReason === undefined ? {} : { statusReason }),
                pixivMode: row.pixiv_mode === 1,
                kind: row.kind === 'linked' ? ('linked' as const) : ('owned' as const),
                rootPath: row.root_path,
            }
        })
        // 全局相册的计数与封面取全库：它是全局图库的相册入口，不能显示散装文件自己的 0。
        // 同一次请求里置顶项与搜索结果可能命中同一个相册，缓存摘要避免重复聚合。
        let looseSummary: AlbumSummaryView | null = null
        const readLooseSummary = (albumId: string): AlbumSummaryView => {
            looseSummary ??= readAlbumSummary(albumId)
            return looseSummary
        }
        const looseIndex = items.findIndex(
            (item) => item.kind === 'linked' && item.rootPath === looseRootPath,
        )
        if (looseIndex >= 0) {
            const loose = items[looseIndex]
            if (loose) {
                items[looseIndex] = readLooseSummary(loose.id)
            }
        }
        // 相册总数很小，COUNT(*) 足够廉价；渲染层统计卡用它，取数 limit 便可收窄。
        // 置顶项被 where 排除在计数之外，总数需补回，与「置顶 + 其余」的条目口径一致。
        const totalRow = database
            .prepare(`SELECT COUNT(*) AS total FROM albums a ${where}`)
            .get(...params) as { total: number }
        return {
            // 置顶项只在第一页出现；后续页已把它从查询中排除，不会重复。
            items: !cursor && pinnedLoose ? [readLooseSummary(pinnedLoose.id), ...items] : items,
            total: totalRow.total + (pinnedLoose ? 1 : 0),
            // 名称排序的排序值是字符串，先做 URL 编码，保证游标内的冒号只作分隔符。
            nextCursor:
                rows.length > limit && last
                    ? `${encodeURIComponent(String(sortValueOf(last)))}:${last.id}`
                    : null,
        }
    })

    router.on(probeAlbumFolderRoute, (ctx) => {
        const target = resolve(ctx.body.rootPath)
        const stat = statSync(target, { throwIfNoEntry: false })
        const exists = stat?.isDirectory() ?? false
        const embedded =
            exists &&
            (existsSync(join(target, '.px', 'index.json')) ||
                existsSync(join(target, '.px', 'album.json')))
        const row = database
            .prepare('SELECT name FROM albums WHERE root_path = ? LIMIT 1')
            .get(target) as { name: string } | undefined
        return {
            exists,
            embedded,
            registered: row !== undefined,
            name: row?.name ?? null,
        }
    })

    router.on(createAlbumRoute, async (ctx) => {
        if (ctx.body.mode === 'linked') {
            return createLinkedAlbum(ctx.body)
        }
        const albumId = generateAlbumId()
        // 空串按「未指定目录」处理：否则会把相册建到进程工作目录下的 `.px`。
        const target = ctx.body.rootPath?.trim() || join(options.dataDir, 'albums', albumId)
        const registered = database
            .prepare('SELECT id FROM albums WHERE root_path = ?')
            .get(target) as { id: string } | undefined
        if (registered) {
            throw new AppError('CONFLICT', '相册目录已登记')
        }
        const embedded =
            existsSync(join(target, '.px', 'index.json')) ||
            existsSync(join(target, '.px', 'album.json'))
        const album = embedded
            ? openAlbumData(join(target, '.px'), target)
            : createAlbumPackage(target, { name: ctx.body.name, id: albumId })
        const now = nowSeconds()
        database
            .prepare(
                `INSERT INTO albums (id, root_path, name, format_version, revision,
                    capabilities_json, status, last_opened_at, last_synced_at, kind, data_dir)
                 VALUES (?, ?, ?, 0, 0, '{}', 'online', ?, ?, 'owned', ?)`,
            )
            .run(album.manifest.id, album.root, album.manifest.name, now, now, album.dataDir)
        syncAlbumMeta(database, album.manifest.id)
        const capabilities = probeAlbumCapabilities(album.root)
        const status = resolveAlbumStatus(capabilities, true)
        saveAlbumCapabilities(database, album.manifest.id, capabilities)
        saveAlbumStatus(database, album.manifest.id, status)
        logger.info('Album created', { albumId: album.manifest.id })
        return {
            id: album.manifest.id,
            name: album.manifest.name,
            pixivMode: false,
            assetCount: 0,
            imageCount: 0,
            videoCount: 0,
            coverAssetId: null,
            coverSeq: null,
            coverUrl: null,
            coverUrls: null,
            updatedAt: now,
            status,
            kind: 'owned' as const,
            rootPath: album.root,
        }
    })

    router.on(updateAlbumRoute, (ctx) => {
        const row = database
            .prepare('SELECT id, root_path, data_dir FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as
            { id: string; root_path: string; data_dir: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const name = ctx.body.name.trim()
        const dataDir = row.data_dir.length > 0 ? row.data_dir : join(row.root_path, '.px')
        if (existsSync(join(dataDir, 'index.json')) || existsSync(join(dataDir, 'album.json'))) {
            renameAlbumData(dataDir, name)
        }
        database
            .prepare('UPDATE albums SET name = ?, last_opened_at = ? WHERE id = ?')
            .run(name, nowSeconds(), row.id)
        syncAlbumMeta(database, row.id)
        const updated = readAlbumSummary(row.id)
        logger.info('Album renamed', { albumId: row.id })
        return updated
    })

    router.on(setAlbumPixivModeRoute, (ctx) => {
        const row = database
            .prepare('SELECT id FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { id: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        database
            .prepare('UPDATE albums SET pixiv_mode = ? WHERE id = ?')
            .run(ctx.body.enabled ? 1 : 0, row.id)
        // 同步进相册包索引，换机/恢复后 Pixiv 模式标记不丢；并通知其它视图刷新相册列表。
        syncAlbumMeta(database, row.id)
        libraryEvents.albumUpdated(row.id)
        logger.info('Pixiv mode toggled', { albumId: row.id, enabled: ctx.body.enabled })
        return readAlbumSummary(row.id)
    })

    /** 正在异步移除的相册：避免同一相册被并发重复删除。 */
    const deletingAlbums = new Set<string>()

    router.on(deleteAlbumRoute, async (ctx) => {
        const row = database
            .prepare('SELECT id, kind, root_path, data_dir FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as
            { id: string; kind: string; root_path: string; data_dir: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        // 全局相册是所有外部文件的收容所：删除记录会让下次打开外部文件时新建空相册，
        // 历史索引也随之丢失，因此接口层直接拒绝。
        if (isLooseAlbum(row.kind, row.root_path)) {
            throw new AppError('BAD_REQUEST', '全局相册不能删除')
        }
        // 删除前必须先挡住在途任务：否则 runImport 会在另一调用栈继续向已删相册 INSERT assets，
        // 产生 album_id 指向不存在相册的孤儿行，并漏进全局图库（ENG-04）。
        const activeTasks = database
            .prepare(
                `SELECT COUNT(*) AS n FROM tasks
                 WHERE album_id = ? AND status IN ('pending', 'running', 'paused')`,
            )
            .get(row.id) as { n: number }
        if (activeTasks.n > 0) {
            throw new AppError('CONFLICT', '相册有进行中的任务，请先取消或等待其结束后再删除')
        }
        if (deletingAlbums.has(row.id)) {
            throw new AppError('CONFLICT', '相册正在移除中，请稍候')
        }
        deletingAlbums.add(row.id)
        try {
            const startedAt = Date.now()
            await deleteAlbumDataAsync(database, row.id)
            // 关联相册的数据存放在数据根 link 下，移除记录时一并清理；用户文件夹保持原样。
            const linkRoot = join(options.dataDir, 'link')
            // 必须按路径段比较，并确认目录名就是相册 ID：避免 data_dir 异常时误删同前缀目录。
            const expectedLinkDir = join(linkRoot, row.id)
            if (row.kind === 'linked' && resolve(row.data_dir) === resolve(expectedLinkDir)) {
                closeAlbumDatabase(row.data_dir)
                await rm(row.data_dir, { recursive: true, force: true }).catch((error: unknown) => {
                    logger.warn('Failed to remove linked album data directory', {
                        albumId: row.id,
                        dataDir: row.data_dir,
                        error: error instanceof Error ? error.message : String(error),
                    })
                })
            }
            // 模块自有表的清理由事件订阅方负责，引擎不感知具体模块。
            libraryEvents.albumDeleted(row.id)
            logger.info('Album removed', { albumId: row.id, elapsedMs: Date.now() - startedAt })
            return { id: row.id }
        } finally {
            deletingAlbums.delete(row.id)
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
        // 散装媒体：所有外部文件进同一个逻辑相册，不再按所在目录拆成多册。
        const linked = await linkLooseFile({
            database,
            dataDir: options.dataDir,
            deviceId: getOrCreateMachineId(options.dataDir),
            filePath,
        })
        return {
            albumId: linked.albumId,
            seq: linked.seq,
            filename: basename(filePath),
            created: linked.created,
        }
    })

    /**
     * 在相册写入锁内执行关联相册的扫描类操作。
     *
     * 与导入/回收站共用同一把锁，避免「重新扫描」与标签、收藏、删除等写操作
     * 同时改索引库导致 SQLITE_BUSY 或最后写入覆盖。
     *
     * @param albumId 相册 ID
     * @param task 扫描任务
     * @returns 任务结果
     */
    async function withLinkedAlbumLock<T>(albumId: string, task: () => T | Promise<T>): Promise<T> {
        const row = database.prepare('SELECT data_dir FROM albums WHERE id = ?').get(albumId) as
            { data_dir: string } | undefined
        const dataDir = row?.data_dir ?? ''
        return dataDir.length > 0 ? withAlbumWriteLock(dataDir, async () => task()) : task()
    }

    router.on(verifyLinkedAlbumRoute, async (ctx) => {
        const row = database
            .prepare('SELECT root_path, kind FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { root_path: string; kind: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (row.kind !== 'linked') {
            return { removed: 0 }
        }
        if (isLooseAlbum(row.kind, row.root_path)) {
            const removed = await withLinkedAlbumLock(ctx.params.albumId, () => {
                const count = unbindLooseAssets(database, ctx.params.albumId).removed
                backfillLooseThumbs(ctx.params.albumId)
                return count
            })
            return { removed }
        }
        // 用户显式确认过才允许越过删除比例熔断：本接口就是「我已确认这些文件不在了」。
        // 走异步分批探测：几万文件的关联相册不会在请求线程里逐行同步 stat。
        const result = await withLinkedAlbumLock(ctx.params.albumId, () =>
            unlinkMissingAssetsAsync(database, ctx.params.albumId, row.root_path, { force: true }),
        )
        if (result.removed > 0) {
            logger.info('Unlinked stale files from linked album', {
                albumId: ctx.params.albumId,
                removed: result.removed,
            })
            // 清理出失效文件：通知内置模块（如 Pixiv）回收对应孤儿行。
            libraryEvents.albumUnlinked(ctx.params.albumId)
        }
        unreadableLinkedAlbums.delete(ctx.params.albumId)
        return { removed: result.removed }
    })

    router.on(rescanLinkedAlbumRoute, async (ctx) => {
        const row = database
            .prepare('SELECT root_path, kind FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { root_path: string; kind: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (row.kind !== 'linked') {
            throw new AppError('BAD_REQUEST', '只有关联相册需要重新扫描')
        }
        if (isLooseAlbum(row.kind, row.root_path)) {
            const removed = await withLinkedAlbumLock(ctx.params.albumId, () => {
                const count = unbindLooseAssets(database, ctx.params.albumId).removed
                backfillLooseThumbs(ctx.params.albumId)
                return count
            })
            return { added: 0, removed, modified: 0 }
        }
        if (!existsSync(row.root_path)) {
            throw new AppError('NOT_FOUND', '源文件夹不存在')
        }
        const linked = await withLinkedAlbumLock(ctx.params.albumId, () =>
            linkFolder({
                database,
                albumId: ctx.params.albumId,
                root: row.root_path,
                deviceId: getOrCreateMachineId(options.dataDir),
            }),
        )
        const result = await withLinkedAlbumLock(ctx.params.albumId, () =>
            unlinkMissingAssetsAsync(database, ctx.params.albumId, row.root_path),
        )
        if (result.skipped) {
            // 自动清理被熔断：记录保留，相册标成异常，由用户在相册设置里显式确认。
            unreadableLinkedAlbums.add(ctx.params.albumId)
        } else {
            unreadableLinkedAlbums.delete(ctx.params.albumId)
            if (result.removed > 0) {
                // 重新扫描清掉失效关联后，通知内置模块（如 Pixiv）回收孤儿行。
                libraryEvents.albumUnlinked(ctx.params.albumId)
            }
        }
        logger.info('Linked album rescanned', {
            albumId: ctx.params.albumId,
            added: linked.added,
            removed: result.removed,
            modified: linked.modified,
            skipped: result.skipped,
        })
        return { added: linked.added, removed: result.removed, modified: linked.modified }
    })

    router.on(setAlbumKindRoute, async (ctx) => {
        const row = database
            .prepare('SELECT id, name, kind, root_path, data_dir FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as
            | { id: string; name: string; kind: string; root_path: string; data_dir: string }
            | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const target = ctx.body.kind
        if (row.kind === target) {
            return readAlbumSummary(row.id)
        }
        // 全局相册是所有外部文件的收容所，不能变成内置相册包。
        if (isLooseAlbum(row.kind, row.root_path)) {
            throw new AppError('BAD_REQUEST', '全局相册不能转换形态')
        }
        const root = row.root_path.trim()
        if (root === '') {
            throw new AppError('BAD_REQUEST', '相册缺少目录，无法转换')
        }
        if (!existsSync(root)) {
            throw new AppError('NOT_FOUND', '相册目录不存在')
        }
        if (target === 'owned') {
            /*
             * 关联 → 内置：在相册目录里补一份 .px，之后由应用接管元数据与缩略图。
             * 媒体文件原地不动，存储键本来就是相对相册根的路径。
             */
            const pxDir = join(root, '.px')
            const manifestPath = join(pxDir, 'index.json')
            if (existsSync(manifestPath)) {
                const existing = openAlbumData(pxDir, root)
                if (existing.manifest.id !== row.id) {
                    throw new AppError('CONFLICT', '目录内已有其他相册的内置数据')
                }
            } else {
                createAlbumPackage(root, { name: row.name, id: row.id })
            }
            database
                .prepare(
                    "UPDATE albums SET kind = 'owned', data_dir = ?, root_path = ? WHERE id = ?",
                )
                .run(pxDir, root, row.id)
            syncAlbumMeta(database, row.id)
            const seqs = (
                database
                    .prepare('SELECT seq FROM assets WHERE album_id = ? ORDER BY seq ASC')
                    .all(row.id) as { seq: number }[]
            ).map((item) => item.seq)
            // 关联相册可能有几万条资产：分块写入并在块间让出事件循环，
            // 否则转换期间其它 IPC 请求会排队等待。
            for (let offset = 0; offset < seqs.length; offset += 500) {
                syncAlbumAssets(database, row.id, seqs.slice(offset, offset + 500))
                await new Promise((resolve) => {
                    setTimeout(resolve, 0)
                })
            }
            const capabilities = probeAlbumCapabilities(root)
            saveAlbumCapabilities(database, row.id, capabilities)
            saveAlbumStatus(database, row.id, resolveAlbumStatus(capabilities, true))
            // 旧的 link/<id> 元数据目录已无引用：关闭连接后删除，避免留下孤儿。
            // 只清理与相册 ID 严格对应的目录，避免 data_dir 异常时误删其它目录。
            const linkRoot = join(options.dataDir, 'link')
            if (
                row.data_dir.length > 0 &&
                resolve(row.data_dir) === resolve(join(linkRoot, row.id))
            ) {
                closeAlbumDatabase(row.data_dir)
                rmSync(row.data_dir, { recursive: true, force: true })
            }
            logger.info('Album converted to owned', { albumId: row.id, root, assets: seqs.length })
        } else {
            /*
             * 内置 → 关联：保留 .px（里面是历史索引），但从此按外部文件夹对待，
             * 扫描以实际文件为准；用户可以在设置里检查新增、删除与修改。
             */
            database.prepare("UPDATE albums SET kind = 'linked' WHERE id = ?").run(row.id)
            logger.info('Album converted to linked', { albumId: row.id, root })
        }
        return readAlbumSummary(row.id)
    })

    router.on(setAlbumCoverRoute, (ctx) => {
        const album = database
            .prepare('SELECT id FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { id: string } | undefined
        if (!album) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (ctx.body.seq !== null) {
            const asset = database
                .prepare(
                    `SELECT seq FROM assets
                     WHERE album_id = ? AND seq = ? AND deleted_at IS NULL`,
                )
                .get(ctx.params.albumId, ctx.body.seq) as { seq: number } | undefined
            if (!asset) {
                throw new AppError('NOT_FOUND', '资产不存在')
            }
        }
        database
            .prepare('UPDATE albums SET cover_seq = ? WHERE id = ?')
            .run(ctx.body.seq, ctx.params.albumId)
        // 封面选择同样写入相册元数据索引，否则重建/恢复后会退回默认封面。
        syncAlbumMeta(database, ctx.params.albumId)
        libraryEvents.albumUpdated(ctx.params.albumId)
        return readAlbumSummary(ctx.params.albumId)
    })

    router.on(listAlbumTagsRoute, (ctx) =>
        queryTags(database, { ...ctx.query, albumId: ctx.params.albumId }),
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
            // 标签改动要落到相册 index.db，否则重建/换机后显示仍是旧标签（ENG-03）。
            syncAlbumTags(database, ctx.params.albumId)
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
        syncAlbumTags(database, ctx.params.albumId)
        return result
    })
}
