import { statSync } from 'node:fs'
import { rename as renameFile, stat as statFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
    AppError,
    batchAssetsRoute,
    cancelAssetVideoRoute,
    copyAssetToAlbumRoute,
    deleteAssetRoute,
    favoriteAssetRoute,
    getAssetFrameRoute,
    getAssetInfoRoute,
    getAssetMediaRoute,
    getAssetSpriteRoute,
    getAssetTagsRoute,
    getAssetThumbnailRoute,
    getAssetVideoRoute,
    listAssetsRoute,
    listLibraryAssetsRoute,
    purgeTrashRoute,
    renameAssetRoute,
    restoreAssetRoute,
    rewriteAssetRoute,
    setAssetTagsRoute,
    type TaskSummary,
    type Router,
} from '../../renderer/contracts'
import { signCacheUrl, signFileUrl } from '../../renderer/contracts/signing'
import {
    assetIdOf,
    buildMediaUrl,
    getAssetRow,
    invalidateMediaUrlCacheForAsset,
    needsPreviewTranscode,
    toAssetSummary,
} from '../asset-rows'
import { openAlbumStore, type AlbumFileRow } from '../data/album/album-store'
import { listAssetRowFromSql, type AssetListRow } from './library-query'
import { getAlbumRecord } from '../data/album/registry'
import { parseTagId } from '../data/tags/tags'
import { resolveInsideRoot } from '../data/util'
import { fromUnixSeconds } from '../data/util/time'
import { type AppDatabase } from '../data/database'
import { assertValidAssetFilename } from '../kernel-helpers'
import {
    readLargerThumbForScale,
    readThumbForProtocol,
    resolveThumbForProtocol,
    type ProtocolThumbResult,
} from '../data/media/thumbs/read'
import { putThumb } from '../data/media/thumbs/cache'
import { clearThumbsForAsset } from '../data/media/thumbs/cache'
import {
    ThumbQueueAbortedError,
    ThumbQueueBusyError,
    ThumbSlotQueue,
} from '../data/media/thumbs/slot-queue'
import { preloadThumbIndex } from '../data/media/thumbs/thumb-index'
import { ensureThumbnailCapacity, estimateThumbnailBytes } from '../data/media/thumbs/quota'
import { getSettingsStore } from '../data/settings'
import { renderThumbShared, renderThumbnailOffthread } from '../data/media/thumbs/render'
import { deleteAssets, purgeAlbumTrash, restoreAssets } from '../data/media/trash'
import { isLooseAlbum } from '../data/album/loose'
import { withAlbumRecordWriteLock } from '../data/locks'
import { copyAssetToAlbum, rewriteAsset } from '../data/media/asset-write'
import { getOrCreateMachineId } from '../data/id'
import { resolveFfprobePath } from '../data/media'
import { probeImageMetadata } from '../data/media/image'
import { scheduleDimensionProbe } from './dimension-queue'
import type { ThumbSize } from '../data/media/thumbs/paths'
import {
    getVideoSprite,
    VideoTranscodeQueue,
    probeVideoFile,
    resolvePlaybackMode,
    transcodeAudioArgs,
    transcodeContainerArgs,
    transcodeFingerprint,
} from '../data/media/video'
import { type VideoEncoderChoice, type VideoProbe } from '../data/media/video'
import { renderVideoFrame } from '../data/media/video/frame'
import { registerVideoTranscode } from '../data/media/video/cache'
import { applyAssetTags, getAssetTags } from '../data/tags'
import type { TaskCenter } from '../data/jobs'
import type { QueryPool } from '../query/query-pool'

/**
 * 资产查询、媒体读取、编辑、标签与相似检索路由（0.4.0）。
 *
 * 单册查询走 AlbumStore，图库查询实时遍历各相册库后在内存归并分页。
 */

/** 资产路由依赖。 */
export interface AssetRouteDeps {
    database: AppDatabase
    mediaSecret: string
    /** 同进程只读查询 worker 池（全库图库等粗粒度查询） */
    queryPool: QueryPool
    options: { dataDir: string }
    libraryEvents: {
        assetWritten: (albumId: number, seq: number) => void
        assetDeleted: (albumId: number, seq: number) => void
        assetRestored: (albumId: number, seq: number) => void
        assetField: (albumId: number, seq: number) => void
        assetPurged: (albumId: number, seqs: readonly number[]) => void
    }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    taskCenter: TaskCenter
    launchAnalysis: (task: TaskSummary) => void
    mediaCacheRoot: string
    videoProbeCache: Map<string, VideoProbe>
    chromiumPlayableContainers: Set<string>
    getVideoEncoder: () => VideoEncoderChoice
    videoTranscodeQueue: VideoTranscodeQueue
    resolveAssetFile: (
        rootPath: string,
        kind: string,
        storageKey: string,
        seqHex?: string,
    ) => { base: string; path: string }
    readCachedTotal: (key: string, compute: () => number) => number
    rememberCachedTotal: (key: string, value: number) => void
    invalidateTotalCache: () => void
    sweepLinkedAlbumsThrottled: () => Promise<void>
    refreshAlbumCounts: (albumId: number, albumRoot: string) => void
    tagAssetsInBatch: (
        albumId: number,
        seqs: number[],
        tagIds: string[],
        mode: 'add' | 'remove' | 'replace',
    ) => number
    renameAssetsInBatch: (
        albumId: number,
        seqs: number[],
        template: { prefix: string; start: number; pad: number },
    ) => Promise<number>
    albumRootPathOf: (database: AppDatabase, albumId: number) => string | null
    decodeCursor: (cursor: string) => { time: number; key: string } | null
    decodeLibraryCursor: (cursor: string) => { value: number; albumId: number; seq: number } | null
    parseTagIds: (tagId: string | undefined, tagIds: string | undefined) => string[]
    escapeLike: (value: string) => string
}

/**
 * 读取原图的色彩空间标签。
 *
 * @param filePath 原图绝对路径
 * @returns 可读标签；无法判断时为 null
 */
const colorSpaceCache = new Map<string, string | null>()

async function readColorSpaceLabel(filePath: string): Promise<string | null> {
    try {
        const info = await statFile(filePath).catch(() => null)
        const key = info ? `${filePath}:${String(info.size)}:${String(info.mtimeMs)}` : filePath
        if (colorSpaceCache.has(key)) {
            return colorSpaceCache.get(key) ?? null
        }
        const { default: sharp } = await import('sharp')
        const metadata = await sharp(filePath).metadata()
        const space = metadata.space ?? null
        let label: string | null
        if (metadata.icc) {
            label = space === null ? 'ICC' : `ICC · ${space}`
        } else if (space === null) {
            label = null
        } else {
            label = space === 'srgb' ? 'sRGB' : space
        }
        if (colorSpaceCache.size >= 512) {
            const oldest = colorSpaceCache.keys().next().value
            if (oldest !== undefined) colorSpaceCache.delete(oldest)
        }
        colorSpaceCache.set(key, label)
        return label
    } catch {
        return null
    }
}

/**
 * 把相册类型映射为历史形态名。
 *
 * @param albumId 相册 ID
 * @param database 应用数据库
 * @returns rootPath 与形态
 */
function albumLocation(database: AppDatabase, albumId: number): { rootPath: string; kind: string } {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        return { rootPath: '', kind: 'owned' }
    }
    if (record.type === 'link') {
        if (isLooseAlbum(record.type, record.path)) {
            return { rootPath: record.path, kind: 'link' }
        }
        return { rootPath: record.path, kind: 'linked' }
    }
    return { rootPath: record.path, kind: 'owned' }
}

/**
 * 扩展名（不含点）。
 *
 * @param filename 文件名
 * @returns 扩展名
 */
function extensionOf(filename: string): string {
    const dot = filename.lastIndexOf('.')
    return dot >= 0 ? filename.slice(dot + 1) : ''
}

/** 异步判断路径是否存在，避免重命名热路径做同步 fs。 */
async function pathExists(target: string): Promise<boolean> {
    try {
        await statFile(target)
        return true
    } catch {
        return false
    }
}

/**
 * 注册资产路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerAssetRoutes(router: Router, deps: AssetRouteDeps): void {
    const {
        database,
        mediaSecret,
        queryPool,
        options,
        logger,
        libraryEvents,
        taskCenter,
        launchAnalysis,
        mediaCacheRoot,
        videoProbeCache,
        chromiumPlayableContainers,
        getVideoEncoder,
        videoTranscodeQueue,
        resolveAssetFile,
        invalidateTotalCache,
        readCachedTotal,
        rememberCachedTotal,
        refreshAlbumCounts,
        tagAssetsInBatch,
        renameAssetsInBatch,
        albumRootPathOf,
        decodeCursor,
        decodeLibraryCursor,
        parseTagIds,
        escapeLike,
    } = deps
    const thumbCacheRoot = join(options.dataDir, 'cache')

    /** 读取资产行并抛出 NOT_FOUND。 */
    const requireFile = (albumId: number, seq: number, activeOnly = false): AlbumFileRow => {
        const row = openAlbumStore(database, albumId).getFile(seq, !activeOnly)
        if (!row || (activeOnly && row.deleted_at !== null)) {
            throw new AppError('NOT_FOUND', '资产不存在或已移入回收站')
        }
        return row
    }

    /**
     * 把列表里仍缺宽高的图片排入有界后台队列；首屏只返回占位，不阻塞探测。
     *
     * @param albumId 相册 ID
     * @param rows 当前页资产行
     * @returns 无
     */
    const scheduleMissingDimensions = (
        albumId: number,
        rows: readonly Pick<
            AlbumFileRow,
            'file_id' | 'storage_key' | 'kind' | 'width' | 'height'
        >[],
    ): void => {
        let scheduled = 0
        const location = albumLocation(database, albumId)
        for (const row of rows) {
            if (scheduled >= 32) break
            if (row.kind !== 'image' || (row.width > 0 && row.height > 0)) continue
            let resolved: { path: string }
            try {
                resolved = resolveAssetFile(location.rootPath, location.kind, row.storage_key)
            } catch {
                continue
            }
            const queued = scheduleDimensionProbe(
                `${String(albumId)}:${String(row.file_id)}`,
                async () => {
                    const store = openAlbumStore(database, albumId)
                    const current = store.getFile(row.file_id, false)
                    if (!current) return
                    const metadata = await probeImageMetadata(resolved.path).catch(() => null)
                    if (!metadata || metadata.width <= 0 || metadata.height <= 0) return
                    store.updateFileExt(row.file_id, {
                        width: metadata.width,
                        height: metadata.height,
                    })
                },
            )
            if (queued) scheduled += 1
        }
    }

    router.on(listAssetsRoute, async (ctx) => {
        if (ctx.signal.aborted) {
            throw new AppError('UNAVAILABLE', '请求已取消')
        }
        const albumId = ctx.params.albumId
        const limit = ctx.query.limit
        const offset = ctx.query.offset
        if (offset !== undefined && ctx.query.cursor) {
            throw new AppError('BAD_REQUEST', '游标与偏移不能同时使用')
        }
        const cursor = ctx.query.cursor ? decodeCursor(ctx.query.cursor) : null
        if (ctx.query.cursor && !cursor) {
            throw new AppError('BAD_REQUEST', '游标格式非法')
        }
        const cursorSeq = cursor ? Number(cursor.key) : 0
        if (cursor && !Number.isInteger(cursorSeq)) {
            throw new AppError('BAD_REQUEST', '游标格式非法')
        }
        const store = openAlbumStore(database, albumId)
        const trash = ctx.query.trash === 'true'
        const tagRefs = parseTagIds(ctx.query.tagId, ctx.query.tagIds)
        const keywordRaw = (ctx.query.search ?? '').trim()
        const keyword = keywordRaw.toLowerCase()
        const refs: number[] = []
        for (const raw of tagRefs) {
            const ref = parseTagId(raw, store.albumId)
            if (!ref || ref.albumId !== store.albumId) {
                return { items: [], nextCursor: null, total: 0 }
            }
            refs.push(ref.tagId)
        }
        // 筛选、排序、游标与分页全部下推 SQL，只为当前页按主键取完整行。
        // 关键词也改成 SQL 条件（文件名 + 标签名/展示名），不再整册读入内存逐行查标签。
        const sortKey = ctx.query.sort ?? 'takenAt'
        const ascendingKeys = ctx.query.direction === 'asc'
        const directionSql = ascendingKeys ? 'ASC' : 'DESC'
        const operatorSql = ascendingKeys ? '>' : '<'
        const orderExpr =
            sortKey === 'addedAt' ? 'f.added_at' : sortKey === 'seq' ? 'f.file_id' : 'f.sort_at'
        const fromSql = `FROM album_files f
            LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id`
        const conditions = [
            'f.album_id = ?',
            trash ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL',
        ]
        const filterParams: Array<string | number> = [store.albumId]
        if (ctx.query.favorite === 'true') {
            conditions.push('f.favorite = 1')
        }
        if (refs.length > 0) {
            // 多标签 AND 用一次分组计数，避免每个标签一条相关 EXISTS 重复探测同一行。
            const placeholders = refs.map(() => '?').join(', ')
            conditions.push(`f.file_id IN (
                SELECT ft.file_id FROM album_file_tags ft
                WHERE ft.album_id = f.album_id AND ft.tag_id IN (${placeholders})
                GROUP BY ft.file_id HAVING COUNT(DISTINCT ft.tag_id) = ?
            )`)
            filterParams.push(...refs, refs.length)
        }
        if (keyword.length > 0) {
            const pattern = `%${escapeLike(keyword)}%`
            const ftsUsable = Array.from(keywordRaw).length >= 3
            const nameCondition = ftsUsable
                ? `f.file_rowid IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)`
                : `f.storage_key LIKE ? ESCAPE '\\'`
            conditions.push(`(${nameCondition} OR EXISTS (
                SELECT 1 FROM album_file_tags ft
                JOIN album_tags t ON t.album_id = ft.album_id AND t.tag_id = ft.tag_id
                WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id
                  AND (t.name LIKE ? ESCAPE '\\' OR t.display_name LIKE ? ESCAPE '\\')
            ))`)
            filterParams.push(
                ftsUsable ? `"${keywordRaw.replaceAll('"', '""')}"` : pattern,
                pattern,
                pattern,
            )
        }
        const totalKey = `${String(store.albumId)}:${conditions.join('|')}:${filterParams.join(',')}`
        const total = readCachedTotal(totalKey, () => {
            const row = store
                .prepare(`SELECT COUNT(*) AS total ${fromSql} WHERE ${conditions.join(' AND ')}`)
                .get(...filterParams) as { total: number } | undefined
            return Number(row?.total ?? 0)
        })
        rememberCachedTotal(totalKey, total)
        const pageConditions = [...conditions]
        const pageParams: Array<string | number> = [...filterParams]
        if (cursor) {
            pageConditions.push(
                `(${orderExpr} ${operatorSql} ? OR (${orderExpr} = ? AND f.file_id ${operatorSql} ?))`,
            )
            pageParams.push(cursor.time, cursor.time, cursorSeq)
        }
        // 列表只投影摘要所需列，不读取 meta_json/sha256/phash 等详情字段。
        let pageSql = `SELECT f.album_id AS album_id, f.file_id AS file_id, f.storage_key AS storage_key,
            f.kind AS kind, f.size AS size, f.added_at AS added_at,
            f.favorite AS favorite, f.deleted_at AS deleted_at,
            COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
            e.taken_at AS taken_at ${fromSql}
            WHERE ${pageConditions.join(' AND ')}
            ORDER BY ${orderExpr} ${directionSql}, f.file_id ${directionSql}
            LIMIT ?`
        const pageParamsWithLimit = [...pageParams, limit + 1]
        if (offset !== undefined) {
            pageSql += ' OFFSET ?'
            pageParamsWithLimit.push(offset)
        }
        const idRows = store.prepare(pageSql).all(...pageParamsWithLimit) as Record<
            string,
            unknown
        >[]
        const page = idRows.slice(0, limit).map(listAssetRowFromSql)
        const last = page.at(-1)
        const sortValueOf = (file: AssetListRow): number =>
            sortKey === 'addedAt'
                ? file.added_at
                : sortKey === 'seq'
                  ? file.file_id
                  : (file.taken_at ?? file.added_at)
        preloadThumbIndex(thumbCacheRoot, store.albumId)
        scheduleMissingDimensions(store.albumId, page)
        return {
            items: page.map((row) => toAssetSummary(mediaSecret, row, thumbCacheRoot)),
            nextCursor:
                idRows.length > limit && last
                    ? `${String(sortValueOf(last))}:${String(last.file_id)}`
                    : null,
            total,
        }
    })

    router.on(listLibraryAssetsRoute, async (ctx) => {
        if (ctx.signal.aborted) {
            throw new AppError('UNAVAILABLE', '请求已取消')
        }
        const limit = ctx.query.limit
        const cursor = ctx.query.cursor ? decodeLibraryCursor(ctx.query.cursor) : null
        if (ctx.query.cursor && cursor === null) {
            throw new AppError('BAD_REQUEST', '图库游标格式不合法')
        }
        const tagRefs = parseTagIds(ctx.query.tagId, ctx.query.tagIds)
        const keyword = (ctx.query.search ?? '').trim().toLowerCase()
        const favoriteOnly = ctx.query.favorite === 'true'
        const pixivOnly = ctx.query.pixiv === 'true'
        // 跨相册归并/排序属于粗粒度只读查询：交给同进程查询 worker，热路径与嵌套占位回写照旧在主线程。
        const result = await queryPool.run('listLibraryAssets', {
            limit,
            cursor,
            tagRefs,
            keyword,
            favoriteOnly,
            pixivOnly,
        })
        for (const albumId of new Set(result.rows.map((row) => row.album_id))) {
            preloadThumbIndex(thumbCacheRoot, albumId)
        }
        for (const albumId of new Set(result.rows.map((row) => row.album_id))) {
            scheduleMissingDimensions(
                albumId,
                result.rows.filter((row) => row.album_id === albumId),
            )
        }
        return {
            items: result.rows.map((row) => toAssetSummary(mediaSecret, row, thumbCacheRoot)),
            nextCursor: result.nextCursor,
            total: result.total,
        }
    })

    router.on(favoriteAssetRoute, (ctx) => {
        const store = openAlbumStore(database, ctx.params.albumId)
        const row = store.getFile(ctx.params.seq, false)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不在库中或已移入回收站')
        }
        store.updateFile(ctx.params.seq, { favorite: ctx.body.favorite ? 1 : 0 })
        invalidateTotalCache()
        libraryEvents.assetField(ctx.params.albumId, ctx.params.seq)
        return toAssetSummary(
            mediaSecret,
            getAssetRow(database, ctx.params.albumId, ctx.params.seq)!,
            thumbCacheRoot,
        )
    })

    router.on(deleteAssetRoute, async (ctx) => {
        const album = getAlbumRecord(database, ctx.params.albumId)
        if (!album) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        const result = await deleteAssets({
            database,
            albumId: album.album_id,
            seqs: [ctx.params.seq],
        })
        if (result.deleted === 0) {
            throw new AppError('NOT_FOUND', '资产不存在或已在回收站')
        }
        invalidateTotalCache()
        const root = albumRootPathOf(database, album.album_id)
        if (root) {
            refreshAlbumCounts(album.album_id, root)
        }
        libraryEvents.assetDeleted(album.album_id, ctx.params.seq)
        return { albumId: album.album_id, seq: ctx.params.seq }
    })

    router.on(restoreAssetRoute, async (ctx) => {
        const result = await restoreAssets({
            database,
            albumId: ctx.params.albumId,
            seqs: [ctx.params.seq],
        })
        if (result.restored === 0) {
            const failure = result.failed[0]
            if (failure) {
                throw new AppError('UNAVAILABLE', `恢复资产失败：${failure.reason}`)
            }
            throw new AppError('NOT_FOUND', '回收站中没有该资产')
        }
        invalidateTotalCache()
        const row = getAssetRow(database, ctx.params.albumId, ctx.params.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        libraryEvents.assetRestored(ctx.params.albumId, ctx.params.seq)
        return toAssetSummary(mediaSecret, row, thumbCacheRoot)
    })

    router.on(purgeTrashRoute, async (ctx) => {
        const result = await purgeAlbumTrash({
            database,
            albumId: ctx.params.albumId,
            seqs: ctx.body.seqs,
            dataDir: options.dataDir,
        })
        if (result.removed > 0) {
            invalidateTotalCache()
            libraryEvents.assetPurged(ctx.params.albumId, result.seqs)
        }
        return result
    })

    router.on(getAssetInfoRoute, async (ctx) => {
        const row = requireFile(ctx.params.albumId, ctx.params.seq)
        const location = albumLocation(database, ctx.params.albumId)
        let meta: unknown
        try {
            meta = JSON.parse(row.meta_json) as unknown
        } catch {
            meta = {}
        }
        let colorSpace: string | null = null
        if (row.kind === 'image' && location.rootPath.length > 0 && row.storage_key.length > 0) {
            try {
                const { path: filePath } = resolveAssetFile(
                    location.rootPath,
                    location.kind,
                    row.storage_key,
                )
                colorSpace = await readColorSpaceLabel(filePath)
            } catch {
                colorSpace = null
            }
        }
        return {
            id: assetIdOf(row.album_id, row.file_id),
            albumId: row.album_id,
            seq: row.file_id,
            filename: row.filename,
            ext: extensionOf(row.filename),
            mime: row.mime,
            kind: row.kind,
            size: row.size,
            width: row.width,
            height: row.height,
            sha256: row.sha256,
            phash: row.phash,
            takenAt: row.taken_at === null ? null : fromUnixSeconds(row.taken_at),
            addedAt: fromUnixSeconds(row.added_at),
            meta,
            originalUrl: buildMediaUrl(mediaSecret, row.album_id, row.file_id, 'original'),
            thumbUrl: buildMediaUrl(mediaSecret, row.album_id, row.file_id, 'thumb'),
            previewUrl: needsPreviewTranscode(row.filename)
                ? buildMediaUrl(mediaSecret, row.album_id, row.file_id, 'preview')
                : null,
            colorSpace,
        }
    })

    router.on(getAssetFrameRoute, async (ctx) => {
        const row = requireFile(ctx.params.albumId, ctx.params.seq)
        const location = albumLocation(database, ctx.params.albumId)
        if (row.kind !== 'video') {
            throw new AppError('BAD_REQUEST', '该资产不是视频')
        }
        const { path: filePath } = resolveAssetFile(
            location.rootPath,
            location.kind,
            row.storage_key,
        )
        const durationMs = row.duration_ms ?? 0
        if (durationMs > 0 && ctx.query.t > durationMs + 1000) {
            throw new AppError('BAD_REQUEST', '时间点超出视频时长')
        }
        const framePath = await renderVideoFrame({
            dataDir: options.dataDir,
            sourcePath: filePath,
            sha256: row.sha256,
            durationMs,
            timeMs: ctx.query.t,
            width: ctx.query.w,
        })
        return { url: signCacheUrl(mediaSecret, framePath, 6 * 60 * 60_000) }
    })

    router.on(getAssetMediaRoute, async (ctx) => {
        const row = requireFile(ctx.params.albumId, ctx.params.seq)
        const location = albumLocation(database, ctx.params.albumId)
        const { base, path: filePath } = resolveAssetFile(
            location.rootPath,
            location.kind,
            row.storage_key,
        )
        const realPath = await resolveInsideRoot(base, filePath)
        if (!realPath) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        return { root: base, path: realPath, mime: row.mime || 'application/octet-stream' }
    })

    interface VideoAssetContext {
        readonly row: {
            kind: string
            sha256: string | null
            duration_ms: number | null
            storage_key: string
            root_path: string
            album_kind: string
        }
        readonly filePath: string
        readonly fileStat: { readonly size: number; readonly mtimeMs: number }
        readonly probeKey: string
    }

    /**
     * 读取视频资产并校验文件存在。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @returns 视频上下文
     */
    function loadVideoContext(albumId: number, seq: number): VideoAssetContext {
        const file = openAlbumStore(database, albumId).getFile(seq, true)
        if (!file) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        if (file.kind !== 'video') {
            throw new AppError('BAD_REQUEST', '该资产不是视频')
        }
        const location = albumLocation(database, albumId)
        const row = {
            kind: file.kind,
            sha256: file.sha256,
            duration_ms: file.duration_ms,
            storage_key: file.storage_key,
            root_path: location.rootPath,
            album_kind: location.kind,
        }
        const { path: filePath } = resolveAssetFile(row.root_path, row.album_kind, row.storage_key)
        const fileStat = (() => {
            try {
                return statSync(filePath)
            } catch {
                throw new AppError('NOT_FOUND', '媒体文件不存在')
            }
        })()
        return {
            row,
            filePath,
            fileStat,
            probeKey: `${filePath}:${String(fileStat.size)}:${String(fileStat.mtimeMs)}`,
        }
    }

    async function resolveVideoProbe(context: VideoAssetContext): Promise<VideoProbe | null> {
        let probe = videoProbeCache.get(context.probeKey)
        if (!probe) {
            const detected = await probeVideoFile(context.filePath, resolveFfprobePath()).catch(
                (): VideoProbe | null => null,
            )
            if (detected) {
                if (videoProbeCache.size >= 32) {
                    const oldest = videoProbeCache.keys().next().value
                    if (oldest !== undefined) {
                        videoProbeCache.delete(oldest)
                    }
                }
                videoProbeCache.set(context.probeKey, detected)
            }
            probe = detected ?? undefined
        }
        return probe ?? null
    }

    function resolveTranscodeTarget(
        context: VideoAssetContext,
        probe: VideoProbe,
    ): {
        cacheKey: string
        outputPath: string
        durationMs: number
        hasAudio: boolean
        sourceHash: string
        fingerprint: string
    } {
        const durationMs = probe.durationMs > 0 ? probe.durationMs : (context.row.duration_ms ?? 0)
        const sourceHash =
            context.row.sha256 ??
            createHash('sha256')
                .update(`${context.filePath}:${String(context.fileStat.size)}`)
                .digest('hex')
        const encoder = getVideoEncoder()
        const fingerprint = transcodeFingerprint(
            [
                ...encoder.args,
                ...(probe.audioCodec === null ? ['-an'] : transcodeAudioArgs),
                ...transcodeContainerArgs,
            ],
            encoder.name,
        )
        return {
            cacheKey: `${sourceHash}-${fingerprint}`,
            outputPath: `${join(mediaCacheRoot, 'video', 'transcode', `${sourceHash}-${fingerprint}.mp4`)}`,
            durationMs,
            hasAudio: probe.audioCodec !== null,
            sourceHash,
            fingerprint,
        }
    }

    router.on(getAssetVideoRoute, async (ctx) => {
        const context = loadVideoContext(ctx.params.albumId, ctx.params.seq)
        const { row, filePath } = context
        const probe = await resolveVideoProbe(context)
        if (!probe) {
            const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase()
            if (chromiumPlayableContainers.has(ext)) {
                logger.warn('Video probe unavailable; serving original file', { filePath })
                return {
                    playable: true,
                    mode: 'direct' as const,
                    url: buildMediaUrl(mediaSecret, ctx.params.albumId, ctx.params.seq, 'original'),
                    width: 0,
                    height: 0,
                    durationMs: row.duration_ms ?? 0,
                    codec: '',
                    audioCodec: '',
                    prepared: true,
                    progress: 1,
                    etaMs: null,
                    queuePosition: 0,
                }
            }
            throw new AppError('UNAVAILABLE', '视频探测失败')
        }
        const durationMs = probe.durationMs > 0 ? probe.durationMs : (row.duration_ms ?? 0)
        const audioCodec = probe.audioCodec ?? ''
        if (resolvePlaybackMode(probe) === 'direct') {
            return {
                playable: true,
                mode: 'direct' as const,
                url: buildMediaUrl(mediaSecret, ctx.params.albumId, ctx.params.seq, 'original'),
                width: probe.width,
                height: probe.height,
                durationMs,
                codec: probe.videoCodec,
                audioCodec,
                prepared: true,
                progress: 1,
                etaMs: null,
                queuePosition: 0,
            }
        }
        const target = resolveTranscodeTarget(context, probe)
        const state = videoTranscodeQueue.prepare({
            cacheKey: target.cacheKey,
            sourcePath: filePath,
            outputPath: target.outputPath,
            durationMs: target.durationMs,
            hasAudio: target.hasAudio,
            encoder: getVideoEncoder(),
            priority: 'high',
        })
        if (state.status === 'failed' || state.status === 'cancelled') {
            throw new AppError('UNAVAILABLE', state.error ?? '视频转码失败')
        }
        const prepared = state.status === 'done'
        if (prepared) {
            registerVideoTranscode(
                options.dataDir,
                target.sourceHash,
                target.fingerprint,
                probe.width,
                probe.height,
                durationMs,
            )
        }
        return {
            playable: prepared,
            mode: 'transcoded' as const,
            url: prepared ? signFileUrl(mediaSecret, state.outputPath, 6 * 60 * 60_000) : '',
            width: probe.width,
            height: probe.height,
            durationMs,
            codec: probe.videoCodec,
            audioCodec,
            prepared,
            progress: prepared ? 1 : state.progress,
            etaMs: state.etaMs,
            queuePosition: state.queuePosition,
        }
    })

    router.on(cancelAssetVideoRoute, async (ctx) => {
        const context = loadVideoContext(ctx.params.albumId, ctx.params.seq)
        const probe = await resolveVideoProbe(context)
        if (!probe || resolvePlaybackMode(probe) === 'direct') {
            return { cancelled: false }
        }
        const target = resolveTranscodeTarget(context, probe)
        return { cancelled: videoTranscodeQueue.cancel(target.cacheKey) }
    })

    router.on(getAssetSpriteRoute, async (ctx) => {
        const context = loadVideoContext(ctx.params.albumId, ctx.params.seq)
        const probe = await resolveVideoProbe(context)
        const durationMs = probe?.durationMs ?? context.row.duration_ms ?? 0
        const sprite = await getVideoSprite({
            dataDir: options.dataDir,
            sourcePath: context.filePath,
            sha256: context.row.sha256,
            durationMs,
            signal: ctx.signal,
        })
        return {
            url: signCacheUrl(mediaSecret, sprite.path, 6 * 60 * 60_000),
            frameWidth: sprite.frameWidth,
            frameHeight: sprite.frameHeight,
            columns: sprite.columns,
            rows: sprite.rows,
            frameCount: sprite.frameCount,
            intervalMs: sprite.intervalMs,
            durationMs: sprite.durationMs,
        }
    })

    /** 小档缩略图并发：压低同时解码路数，避免整屏滚动把前台交互与磁盘挤满。 */
    const thumbGenQueue = new ThumbSlotQueue(3, 1024)
    /** 大档缩略图解码内存更高：单独限 1 路，避免多张大图同时打满内存。 */
    const largeThumbGenQueue = new ThumbSlotQueue(1, 256)

    const smallThumbInflight = new Map<string, Promise<ProtocolThumbResult | null>>()
    async function generateSmallThumb(
        albumId: number,
        seq: number,
        sizeParam: ThumbSize,
        signal?: AbortSignal,
    ) {
        const isAborted = (): boolean => signal?.aborted === true
        if (isAborted()) {
            return null
        }
        const size = sizeParam
        const inflightKey = `${String(albumId)}:${String(seq)}:${String(size)}`
        const existing = smallThumbInflight.get(inflightKey)
        if (existing) {
            return existing
        }
        const task = (async (): Promise<ProtocolThumbResult | null> => {
            const file = openAlbumStore(database, albumId).getFile(seq, false)
            const location = albumLocation(database, albumId)
            if (!file || file.kind !== 'image') {
                return null
            }
            const cacheRoot = join(options.dataDir, 'cache')
            const runTask = async (): Promise<ProtocolThumbResult | null> => {
                try {
                    if (isAborted()) {
                        return null
                    }
                    const limitBytes =
                        getSettingsStore(options.dataDir).get('browsing.thumbnailCacheLimitGb') *
                        1024 ** 3
                    const allowed = await ensureThumbnailCapacity(
                        cacheRoot,
                        limitBytes,
                        estimateThumbnailBytes(size),
                    )
                    if (!allowed) {
                        return null
                    }
                    const resolved = resolveAssetFile(
                        location.rootPath,
                        location.kind,
                        file.storage_key,
                    )
                    const fingerprint = file.sha256 ?? `${file.storage_key}:${String(file.size)}`
                    // 任意档位都优先由已生成的更大档缩小，避免为了补档再完整解码一次原图。
                    const larger = await readLargerThumbForScale(cacheRoot, albumId, seq, size)
                    const source: string | Buffer =
                        larger !== null && larger.length > 0 ? larger : resolved.path
                    const { data } = await renderThumbShared(albumId, seq, size, async () => ({
                        data: await renderThumbnailOffthread(source, size),
                        fingerprint,
                    }))
                    if (isAborted()) {
                        return null
                    }
                    await putThumb({
                        cacheRoot,
                        albumId,
                        assetSeq: seq,
                        size,
                        data,
                        fingerprint,
                    })
                    return await readThumbForProtocol(cacheRoot, albumId, seq, size)
                } catch {
                    return null
                }
            }
            const run = async (): Promise<ProtocolThumbResult | null> => {
                try {
                    return size >= 1024
                        ? await largeThumbGenQueue.run(runTask, signal)
                        : await thumbGenQueue.run(runTask, signal)
                } catch (error) {
                    if (error instanceof ThumbQueueAbortedError) {
                        return null
                    }
                    if (error instanceof ThumbQueueBusyError) {
                        throw new AppError('UNAVAILABLE', error.message)
                    }
                    throw error
                }
            }
            return run()
        })()
        smallThumbInflight.set(inflightKey, task)
        try {
            return await task
        } finally {
            if (smallThumbInflight.get(inflightKey) === task) {
                smallThumbInflight.delete(inflightKey)
            }
        }
    }

    router.on(getAssetThumbnailRoute, async (ctx) => {
        const cacheRoot = join(options.dataDir, 'cache')
        if (ctx.query.meta === 'true') {
            const meta = await resolveThumbForProtocol(
                cacheRoot,
                ctx.params.albumId,
                ctx.params.seq,
                ctx.params.size,
            )
            if (!meta) {
                throw new AppError('NOT_FOUND', '缩略图尚未生成')
            }
            return {
                bytes: null,
                revision: meta.revision,
                fallback: meta.fallback,
                size: meta.size,
            }
        }
        let result = await readThumbForProtocol(
            cacheRoot,
            ctx.params.albumId,
            ctx.params.seq,
            ctx.params.size,
        )
        if (!result) {
            result = await generateSmallThumb(
                ctx.params.albumId,
                ctx.params.seq,
                ctx.params.size,
                ctx.signal,
            )
        }
        if (!result) {
            throw new AppError('NOT_FOUND', '缩略图尚未生成')
        }
        return {
            bytes: result.data,
            revision: result.revision,
            fallback: result.fallback,
            size: ctx.params.size,
        }
    })

    router.on(renameAssetRoute, async (ctx) => {
        const filename = ctx.body.filename
        assertValidAssetFilename(filename)
        const record = getAlbumRecord(database, ctx.params.albumId)
        if (!record) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (record.type === 'link') {
            throw new AppError('CONFLICT', '关联相册是只读引用，不支持重命名源文件')
        }
        await withAlbumRecordWriteLock(database, record.album_id, async () => {
            const store = openAlbumStore(database, record.album_id)
            const file = store.getFile(ctx.params.seq, false)
            if (!file) {
                throw new AppError('NOT_FOUND', '资产不存在或已移入回收站')
            }
            const slash = file.storage_key.lastIndexOf('/')
            const directory = slash >= 0 ? file.storage_key.slice(0, slash + 1) : ''
            const nextKey = `${directory}${filename}`
            if (nextKey === file.storage_key) {
                return
            }
            const oldPath = join(record.path, file.storage_key)
            const newPath = join(record.path, nextKey)
            if (await pathExists(newPath)) {
                throw new AppError('CONFLICT', '同名文件已存在')
            }
            if (!(await pathExists(oldPath))) {
                throw new AppError('NOT_FOUND', '资产源文件不存在')
            }
            await renameFile(oldPath, newPath)
            try {
                store.updateFile(ctx.params.seq, { storage_key: nextKey })
            } catch (error) {
                await renameFile(newPath, oldPath).catch(() => undefined)
                throw error
            }
        })
        clearThumbsForAsset(join(options.dataDir, 'cache'), record.album_id, ctx.params.seq)
        invalidateMediaUrlCacheForAsset(record.album_id, ctx.params.seq)
        invalidateTotalCache()
        libraryEvents.assetField(ctx.params.albumId, ctx.params.seq)
        return toAssetSummary(
            mediaSecret,
            getAssetRow(database, ctx.params.albumId, ctx.params.seq)!,
            thumbCacheRoot,
        )
    })

    router.on(rewriteAssetRoute, async (ctx) => {
        await rewriteAsset({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            dataUrl: ctx.body.dataUrl,
        })
        invalidateMediaUrlCacheForAsset(ctx.params.albumId, ctx.params.seq)
        const row = getAssetRow(database, ctx.params.albumId, ctx.params.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        const root = albumRootPathOf(database, ctx.params.albumId)
        if (root) {
            refreshAlbumCounts(ctx.params.albumId, root)
        }
        return toAssetSummary(mediaSecret, row, thumbCacheRoot)
    })

    router.on(copyAssetToAlbumRoute, async (ctx) => {
        const targetAlbumId = ctx.body.targetAlbumId
        const edited = ctx.body.dataUrl
        const copied = await copyAssetToAlbum({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            targetAlbumId,
            deviceId: getOrCreateMachineId(options.dataDir),
            ...(edited === undefined ? {} : { dataUrl: edited }),
        })
        libraryEvents.assetWritten(targetAlbumId, copied.seq)
        if (!copied.analyzed) {
            const active = taskCenter
                .list({ albumId: targetAlbumId, limit: 50 })
                .items.some(
                    (item) =>
                        item.type === 'analyze' &&
                        (item.status === 'pending' ||
                            item.status === 'running' ||
                            item.status === 'paused'),
                )
            if (!active) {
                launchAnalysis(
                    taskCenter.create({
                        type: 'analyze',
                        albumId: targetAlbumId,
                        payload: { source: 'copy' },
                    }),
                )
            }
        }
        const row = getAssetRow(database, targetAlbumId, copied.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        const root = albumRootPathOf(database, targetAlbumId)
        if (root) {
            refreshAlbumCounts(targetAlbumId, root)
        }
        invalidateTotalCache()
        return toAssetSummary(mediaSecret, row, thumbCacheRoot)
    })

    router.on(batchAssetsRoute, async (ctx) => {
        invalidateTotalCache()
        if (ctx.body.action === 'tag') {
            if (!ctx.body.mode) {
                throw new AppError('BAD_REQUEST', '批量标签需要指定写入方式')
            }
            const affected = tagAssetsInBatch(
                ctx.params.albumId,
                ctx.body.seqs,
                ctx.body.tagIds ?? [],
                ctx.body.mode,
            )
            return { affected }
        }
        if (ctx.body.action === 'rename') {
            const template = ctx.body.rename
            if (!template) {
                throw new AppError('BAD_REQUEST', '批量重命名需要提供模板')
            }
            const affected = await renameAssetsInBatch(ctx.params.albumId, ctx.body.seqs, template)
            invalidateMediaUrlCacheForAsset(ctx.params.albumId)
            return { affected }
        }
        if (ctx.body.action === 'delete') {
            const deleted = await deleteAssets({
                database,
                albumId: ctx.params.albumId,
                seqs: ctx.body.seqs,
            })
            for (const seq of deleted.seqs) {
                libraryEvents.assetDeleted(ctx.params.albumId, seq)
            }
            return { affected: deleted.deleted }
        }
        if (ctx.body.action === 'restore') {
            const restored = await restoreAssets({
                database,
                albumId: ctx.params.albumId,
                seqs: ctx.body.seqs,
            })
            for (const seq of restored.seqs) {
                libraryEvents.assetRestored(ctx.params.albumId, seq)
            }
            if (restored.failed.length > 0) {
                return { affected: restored.restored, failed: restored.failed }
            }
            return { affected: restored.restored }
        }
        const favorite = ctx.body.action === 'favorite' ? 1 : 0
        const store = openAlbumStore(database, ctx.params.albumId)
        const affected = store.setFavoriteBatch(ctx.body.seqs, favorite)
        if (ctx.body.action === 'favorite' || ctx.body.action === 'unfavorite') {
            for (const seq of new Set(ctx.body.seqs)) {
                libraryEvents.assetField(ctx.params.albumId, seq)
            }
        }
        return { affected }
    })

    router.on(getAssetTagsRoute, (ctx) => ({
        items: getAssetTags(database, ctx.params.albumId, ctx.params.seq),
    }))

    router.on(setAssetTagsRoute, (ctx) => {
        const items = applyAssetTags(database, ctx.params.albumId, ctx.params.seq, ctx.body.names)
        invalidateTotalCache()
        return { items }
    })
}
