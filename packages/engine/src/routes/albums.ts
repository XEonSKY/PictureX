import { existsSync, rmSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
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
} from '@picturex/contracts'
import { buildMediaUrl, buildThumbUrls } from '../asset-rows'
import { type AlbumRow, type AlbumStatusValue } from '../asset-rows'
import { linkFolder, unlinkMissingAssets } from '@picturex/core/album/linked'
import {
    isLooseAlbum,
    linkLooseFile,
    looseRootPath,
    unbindLooseAssets,
} from '@picturex/core/album/loose'
import { thumbsPrepare, type AppDatabase } from '@picturex/core/db'
import { emit } from '@picturex/core/hooks'
import { importVectorCache } from '../vector-cache'
import { EMBEDDING_DIM, EMBEDDING_MODEL_ID, EMBEDDING_QUANT } from '../ai/embedding'
import { invalidateAlbumVectorIndex } from '../vector'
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
} from '@picturex/core/album'
import { generateAlbumId, getOrCreateMachineId } from '@picturex/core/id'
import { deleteAlbumTag, renameAlbumTag } from '@picturex/core/tags/asset-tags'
import { queryTags } from '@picturex/core/tags/query'
import { getSettingsStore } from '@picturex/core/settings'
import { type Router } from '@picturex/contracts'

/** 相册摘要：列表、创建与更新共用同一结构。 */
interface AlbumSummary {
    id: string
    name: string
    assetCount: number
    imageCount: number
    videoCount: number
    coverAssetId: string | null
    coverSeq: number | null
    coverUrl: string | null
    coverUrls: Partial<Record<number, string>> | null
    updatedAt: number
    status: AlbumStatusValue
    pixivMode: boolean
    kind: 'owned' | 'linked'
    rootPath: string | null
}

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
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    readAlbumSummary: (albumId: string) => AlbumSummary
    readAlbumCounts: () => Map<string, { assets: number; images: number; videos: number }>
    linkedStatusOf: (
        albumId: string,
        kind: string,
        rootPath: string,
        stored: string,
    ) => AlbumStatusValue
    createLinkedAlbum: (body: { name: string; rootPath?: string }) => Promise<AlbumSummary>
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
        readAlbumSummary,
        readAlbumCounts,
        linkedStatusOf,
        createLinkedAlbum,
        backfillLooseThumbs,
        unreadableLinkedAlbums,
        decodeAlbumCursor,
        escapeLike,
    } = deps

    router.get(listAlbumsRoute, (ctx) => {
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
                SELECT album_id,
                    COUNT(*) AS asset_count,
                    SUM(CASE WHEN kind <> 'video' THEN 1 ELSE 0 END) AS image_count,
                    SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END) AS video_count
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
            (SELECT x.global_id FROM assets x WHERE x.album_id = a.id AND x.deleted_at IS NULL
             AND x.seq = COALESCE(
                 (SELECT z.seq FROM assets z
                  WHERE z.album_id = a.id AND z.seq = a.cover_seq AND z.deleted_at IS NULL),
                 (SELECT y.seq FROM assets y
                  WHERE y.album_id = a.id AND y.deleted_at IS NULL
                  ORDER BY COALESCE(y.taken_at, y.added_at) DESC, y.seq DESC LIMIT 1))
             LIMIT 1) AS cover_asset_id,
            COALESCE(
                (SELECT z.seq FROM assets z
                 WHERE z.album_id = a.id AND z.seq = a.cover_seq AND z.deleted_at IS NULL),
                (SELECT y.seq FROM assets y
                 WHERE y.album_id = a.id AND y.deleted_at IS NULL
                 ORDER BY COALESCE(y.taken_at, y.added_at) DESC, y.seq DESC LIMIT 1)) AS cover_seq`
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
        const items: AlbumSummary[] = page.map((row) => {
            const extra = counts?.get(row.id)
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
                updatedAt: row.updated_at,
                status: linkedStatusOf(row.id, row.kind, row.root_path, row.status),
                pixivMode: row.pixiv_mode === 1,
                kind: row.kind === 'linked' ? ('linked' as const) : ('owned' as const),
                rootPath: row.root_path,
            }
        })
        // 全局相册的计数与封面取全库：它是全局图库的相册入口，不能显示散装文件自己的 0。
        const looseIndex = items.findIndex(
            (item) => item.kind === 'linked' && item.rootPath === looseRootPath,
        )
        if (looseIndex >= 0) {
            const loose = items[looseIndex]
            if (loose) {
                items[looseIndex] = readAlbumSummary(loose.id)
            }
        }
        return {
            // 置顶项只在第一页出现；后续页已把它从查询中排除，不会重复。
            items: !cursor && pinnedLoose ? [readAlbumSummary(pinnedLoose.id), ...items] : items,
            // 名称排序的排序值是字符串，先做 URL 编码，保证游标内的冒号只作分隔符。
            nextCursor:
                rows.length > limit && last
                    ? `${encodeURIComponent(String(sortValueOf(last)))}:${last.id}`
                    : null,
        }
    })

    router.post(probeAlbumFolderRoute, (ctx) => {
        const target = resolve(ctx.body.rootPath)
        const stat = statSync(target, { throwIfNoEntry: false })
        const exists = stat?.isDirectory() ?? false
        const embedded = exists && existsSync(join(target, '.px', 'album.json'))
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

    router.post(createAlbumRoute, async (ctx) => {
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
        const embedded = existsSync(join(target, '.px', 'album.json'))
        const album = embedded
            ? openAlbumData(join(target, '.px'), target)
            : createAlbumPackage(target, { name: ctx.body.name, id: albumId })
        const now = Date.now()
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
        if (getSettingsStore(options.dataDir).get('indexing.vectorCacheExport')) {
            try {
                const imported = await importVectorCache({
                    database,
                    dataDir: album.dataDir,
                    albumId: album.manifest.id,
                    expected: {
                        modelId: EMBEDDING_MODEL_ID,
                        dim: EMBEDDING_DIM,
                        quant: EMBEDDING_QUANT,
                    },
                })
                if (imported.imported > 0) {
                    invalidateAlbumVectorIndex(album.manifest.id)
                    logger.info('Vector cache imported', {
                        albumId: album.manifest.id,
                        imported: imported.imported,
                    })
                }
            } catch (error) {
                logger.warn(
                    'Vector cache import failed',
                    error instanceof Error ? error.message : error,
                )
            }
        }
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

    router.patch(updateAlbumRoute, (ctx) => {
        const row = database
            .prepare('SELECT id, root_path, data_dir FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as
            { id: string; root_path: string; data_dir: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const name = ctx.body.name.trim()
        const dataDir = row.data_dir.length > 0 ? row.data_dir : join(row.root_path, '.px')
        if (existsSync(join(dataDir, 'album.json'))) {
            renameAlbumData(dataDir, name)
        }
        database
            .prepare('UPDATE albums SET name = ?, last_opened_at = ? WHERE id = ?')
            .run(name, Date.now(), row.id)
        syncAlbumMeta(database, row.id)
        const updated = readAlbumSummary(row.id)
        logger.info('Album renamed', { albumId: row.id })
        return updated
    })

    router.patch(setAlbumPixivModeRoute, (ctx) => {
        const row = database
            .prepare('SELECT id FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { id: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        database
            .prepare('UPDATE albums SET pixiv_mode = ? WHERE id = ?')
            .run(ctx.body.enabled ? 1 : 0, row.id)
        logger.info('Pixiv mode toggled', { albumId: row.id, enabled: ctx.body.enabled })
        return readAlbumSummary(row.id)
    })

    router.delete(deleteAlbumRoute, (ctx) => {
        const row = database
            .prepare('SELECT id, kind, data_dir FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { id: string; kind: string; data_dir: string } | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        thumbsPrepare(database, 'DELETE FROM thumb_index WHERE album_id = ?').run(row.id)
        database.transaction(() => {
            for (const table of ['assets', 'tags', 'asset_tags', 'asset_lqip', 'album_locks']) {
                database.prepare(`DELETE FROM ${table} WHERE album_id = ?`).run(row.id)
            }
            database.prepare('DELETE FROM albums WHERE id = ?').run(row.id)
        })
        // 关联相册的数据存放在数据根 link 下，移除记录时一并清理；用户文件夹保持原样。
        const linkRoot = join(options.dataDir, 'link')
        // 必须按路径段比较：字符串前缀会把 link-evil 当成 link 目录。
        if (
            row.kind === 'linked' &&
            (row.data_dir === linkRoot || row.data_dir.startsWith(`${linkRoot}${sep}`))
        ) {
            closeAlbumDatabase(row.data_dir)
            rmSync(row.data_dir, { recursive: true, force: true })
        }
        // 插件自有表的清理由事件订阅方负责，引擎不感知具体插件。
        emit('album.deleted', { database, albumId: row.id })
        logger.info('Album removed', { albumId: row.id })
        return { id: row.id }
    })

    router.post(linkExternalFileRoute, async (ctx) => {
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

    router.post(verifyLinkedAlbumRoute, (ctx) => {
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
            const removed = unbindLooseAssets(database, ctx.params.albumId).removed
            backfillLooseThumbs(ctx.params.albumId)
            return { removed }
        }
        // 用户显式确认过才允许越过删除比例熔断：本接口就是「我已确认这些文件不在了」。
        const result = unlinkMissingAssets(database, ctx.params.albumId, row.root_path, {
            force: true,
        })
        if (result.removed > 0) {
            logger.info('Unlinked stale files from linked album', {
                albumId: ctx.params.albumId,
                removed: result.removed,
            })
        }
        unreadableLinkedAlbums.delete(ctx.params.albumId)
        return { removed: result.removed }
    })

    router.post(rescanLinkedAlbumRoute, async (ctx) => {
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
            const removed = unbindLooseAssets(database, ctx.params.albumId).removed
            return { added: 0, removed, modified: 0 }
        }
        if (!existsSync(row.root_path)) {
            throw new AppError('NOT_FOUND', '源文件夹不存在')
        }
        const linked = await linkFolder({
            database,
            albumId: ctx.params.albumId,
            root: row.root_path,
            deviceId: getOrCreateMachineId(options.dataDir),
        })
        const result = unlinkMissingAssets(database, ctx.params.albumId, row.root_path)
        if (result.skipped) {
            // 自动清理被熔断：记录保留，相册标成异常，由用户在相册设置里显式确认。
            unreadableLinkedAlbums.add(ctx.params.albumId)
        } else {
            unreadableLinkedAlbums.delete(ctx.params.albumId)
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

    router.post(setAlbumKindRoute, async (ctx) => {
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
            const manifestPath = join(pxDir, 'album.json')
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
            const linkRoot = join(options.dataDir, 'link')
            if (
                row.data_dir.length > 0 &&
                row.data_dir !== pxDir &&
                row.data_dir.startsWith(`${linkRoot}${sep}`)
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

    router.patch(setAlbumCoverRoute, (ctx) => {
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
        return readAlbumSummary(ctx.params.albumId)
    })

    router.get(listAlbumTagsRoute, (ctx) =>
        queryTags(database, { ...ctx.query, albumId: ctx.params.albumId }),
    )

    router.patch(updateAlbumTagRoute, (ctx) => {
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

    router.delete(deleteAlbumTagRoute, (ctx) => {
        const result = deleteAlbumTag(database, ctx.params.albumId, ctx.params.tagId)
        if (!result) {
            throw new AppError('NOT_FOUND', '标签不存在')
        }
        return result
    })
}
