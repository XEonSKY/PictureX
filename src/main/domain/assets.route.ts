import { statSync, existsSync } from 'node:fs'
import { rename as renameFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, isAbsolute, join, resolve } from 'node:path'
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
    invalidateMediaUrlCache,
    needsPreviewTranscode,
    toAssetSummary,
} from '../asset-rows'
import { openAlbumStore, type AlbumFileRow } from '../data/album/album-store'
import { getAlbumRecord, listAlbumRecords } from '../data/album/registry'
import { probeImageSize } from '../data/import/probe'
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
import { ensureThumbnailCapacity, estimateThumbnailBytes } from '../data/media/thumbs/quota'
import { getSettingsStore } from '../data/settings'
import { renderThumbShared, renderThumbnailOffthread } from '../data/media/thumbs/render'
import { deleteAssets, purgeAlbumTrash, restoreAssets } from '../data/media/trash'
import { isLooseAlbum } from '../data/album/loose'
import { withAlbumRecordWriteLock } from '../data/locks'
import { copyAssetToAlbum, rewriteAsset } from '../data/media/asset-write'
import { getOrCreateMachineId } from '../data/id'
import { resolveFfmpegPath } from '../data/media'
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

/**
 * 资产查询、媒体读取、编辑、标签与相似检索路由（0.4.0）。
 *
 * 单册查询走 AlbumStore，图库查询实时遍历各相册库后在内存归并分页。
 */

/** 资产路由依赖。 */
export interface AssetRouteDeps {
    database: AppDatabase
    mediaSecret: string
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
    LIBRARY_CURSOR_VERSION: string
    parseTagIds: (tagId: string | undefined, tagIds: string | undefined) => string[]
    escapeLike: (value: string) => string
}

/**
 * 读取原图的色彩空间标签。
 *
 * @param filePath 原图绝对路径
 * @returns 可读标签；无法判断时为 null
 */
async function readColorSpaceLabel(filePath: string): Promise<string | null> {
    try {
        const { default: sharp } = await import('sharp')
        const metadata = await sharp(filePath).metadata()
        const space = metadata.space ?? null
        if (metadata.icc) {
            return space === null ? 'ICC' : `ICC · ${space}`
        }
        if (space === null) {
            return null
        }
        return space === 'srgb' ? 'sRGB' : space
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

/**
 * 把 SQL 查询出的资产列还原为 AlbumFileRow，字段口径与 AlbumStore.listFiles 一致。
 *
 * @param row 查询行
 * @returns 资产行
 */
function albumFileRowFromSql(row: Record<string, unknown>): AlbumFileRow {
    const nullableNumber = (value: unknown): number | null =>
        value === null || value === undefined ? null : Number(value)
    const textOf = (value: unknown, fallback: string): string =>
        typeof value === 'string'
            ? value
            : typeof value === 'number' || typeof value === 'bigint'
              ? String(value)
              : fallback
    const nullableString = (value: unknown): string | null =>
        value === null || value === undefined ? null : textOf(value, '')
    const storageKey = textOf(row['storage_key'], '')
    return {
        album_id: Number(row['album_id']),
        file_id: Number(row['file_id']),
        storage_key: storageKey,
        filename: basename(storageKey.replaceAll('\\', '/')),
        mime: textOf(row['mime'], ''),
        kind: row['kind'] === 'video' ? 'video' : 'image',
        size: Number(row['size'] ?? 0),
        added_at: Number(row['added_at'] ?? 0),
        favorite: Number(row['favorite'] ?? 0),
        deleted_at: nullableNumber(row['deleted_at']),
        width: Number(row['width'] ?? 0),
        height: Number(row['height'] ?? 0),
        duration_ms: nullableNumber(row['duration_ms']),
        sha256: nullableString(row['sha256']),
        phash: nullableString(row['phash']),
        taken_at: nullableNumber(row['taken_at']),
        meta_json: textOf(row['meta_json'], '{}'),
    }
}

/**
 * 为尚未完成分析的相册占位资产补读真实尺寸。
 *
 * 关联大目录时只登记文件信息，尺寸由后台分析补齐；瀑布流首次展示当前页时
 * 先按需探测这一页的图片头，避免整页按 1×1 占位排版，同时把结果写回资产库。
 *
 * @param database 应用数据库
 * @param rows 当前页资产行（按返回顺序）
 * @returns 补齐尺寸后的资产行
 */
async function resolvePlaceholderAssetSizes(
    database: AppDatabase,
    rows: readonly AlbumFileRow[],
): Promise<AlbumFileRow[]> {
    const placeholders = rows.filter((row) => row.width <= 1 || row.height <= 1)
    if (placeholders.length === 0) {
        return [...rows]
    }
    const byAlbum = new Map<number, AlbumFileRow[]>()
    for (const row of placeholders) {
        const list = byAlbum.get(row.album_id) ?? []
        list.push(row)
        byAlbum.set(row.album_id, list)
    }
    const resolved = new Map<string, { width: number; height: number }>()
    await Promise.all(
        [...byAlbum].map(async ([albumId, items]) => {
            const album = getAlbumRecord(database, albumId)
            if (!album || (album.type !== 'link' && album.type !== 'normal') || album.path === '') {
                return
            }
            const store = openAlbumStore(database, albumId)
            await Promise.all(
                items.map(async (row) => {
                    const path = isAbsolute(row.storage_key)
                        ? row.storage_key
                        : resolve(album.path, row.storage_key)
                    let size: { width: number; height: number } | null = null
                    try {
                        if (row.kind === 'video') {
                            const probe = await probeVideoFile(path)
                            size = {
                                width: Math.max(1, probe.width),
                                height: Math.max(1, probe.height),
                            }
                        } else {
                            size = await probeImageSize(path)
                        }
                    } catch {
                        size = null
                    }
                    if (!size || size.width <= 0 || size.height <= 0) {
                        return
                    }
                    store.updateFileExt(row.file_id, {
                        width: size.width,
                        height: size.height,
                    })
                    resolved.set(`${String(row.album_id)}:${String(row.file_id)}`, size)
                }),
            )
        }),
    )
    if (resolved.size === 0) {
        return [...rows]
    }
    return rows.map((row) => {
        const size = resolved.get(`${String(row.album_id)}:${String(row.file_id)}`)
        return size ? { ...row, ...size } : row
    })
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
        sweepLinkedAlbumsThrottled,
        refreshAlbumCounts,
        tagAssetsInBatch,
        renameAssetsInBatch,
        albumRootPathOf,
        decodeCursor,
        decodeLibraryCursor,
        LIBRARY_CURSOR_VERSION,
        parseTagIds,
    } = deps

    /** 读取资产行并抛出 NOT_FOUND。 */
    const requireFile = (albumId: number, seq: number, activeOnly = false): AlbumFileRow => {
        const row = openAlbumStore(database, albumId).getFile(seq, !activeOnly)
        if (!row || (activeOnly && row.deleted_at !== null)) {
            throw new AppError('NOT_FOUND', '资产不存在或已移入回收站')
        }
        return row
    }

    /** 判断资产是否命中标签过滤。 */
    const matchesTagRefs = (
        store: ReturnType<typeof openAlbumStore>,
        fileId: number,
        refs: readonly string[],
    ): boolean => {
        if (refs.length === 0) {
            return true
        }
        const own = new Set(store.listFileTagIds(fileId))
        for (const raw of refs) {
            const ref = parseTagId(raw, store.albumId)
            if (!ref || ref.albumId !== store.albumId || !own.has(ref.tagId)) {
                return false
            }
        }
        return true
    }

    /** 读取相册全部标签的搜索文本映射。 */
    const tagTextOf = (store: ReturnType<typeof openAlbumStore>): Map<number, string> => {
        const map = new Map<number, string>()
        for (const tag of store.listTags()) {
            map.set(tag.tag_id, `${tag.name} ${tag.display_name}`.toLowerCase())
        }
        return map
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
        const keyword = (ctx.query.search ?? '').trim().toLowerCase()
        if (keyword.length === 0) {
            // 常规列表：筛选、排序、游标与分页全部下推 SQL，只为当前页按主键取完整行。
            // 旧实现每次请求都把整册资产读成对象，8 万张的相册单页就要 200ms 以上。
            const refs: number[] = []
            let hasInvalidRef = false
            for (const raw of tagRefs) {
                const ref = parseTagId(raw, store.albumId)
                if (!ref || ref.albumId !== store.albumId) {
                    hasInvalidRef = true
                    break
                }
                refs.push(ref.tagId)
            }
            if (hasInvalidRef) {
                return { items: [], nextCursor: null, total: 0 }
            }
            const sortKey = ctx.query.sort ?? 'takenAt'
            const ascendingKeys = ctx.query.direction === 'asc'
            const directionSql = ascendingKeys ? 'ASC' : 'DESC'
            const operatorSql = ascendingKeys ? '>' : '<'
            const orderExpr =
                sortKey === 'addedAt'
                    ? 'f.added_at'
                    : sortKey === 'seq'
                      ? 'f.file_id'
                      : 'COALESCE(e.taken_at, f.added_at)'
            const fromSql = `FROM album_files f
                LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id`
            const conditions = [
                'f.album_id = ?',
                trash ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL',
            ]
            const filterParams: number[] = [store.albumId]
            if (ctx.query.favorite === 'true') {
                conditions.push('f.favorite = 1')
            }
            for (const tagId of refs) {
                conditions.push(`EXISTS (
                    SELECT 1 FROM album_file_tags ft
                    WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id AND ft.tag_id = ?
                )`)
                filterParams.push(tagId)
            }
            const totalRow = store
                .prepare(`SELECT COUNT(*) AS total ${fromSql} WHERE ${conditions.join(' AND ')}`)
                .get(...filterParams) as { total: number } | undefined
            const pageConditions = [...conditions]
            const pageParams: number[] = [...filterParams]
            if (cursor) {
                pageConditions.push(
                    `(${orderExpr} ${operatorSql} ? OR (${orderExpr} = ? AND f.file_id ${operatorSql} ?))`,
                )
                pageParams.push(cursor.time, cursor.time, cursorSeq)
            }
            let pageSql = `SELECT f.file_id AS file_id ${fromSql}
                WHERE ${pageConditions.join(' AND ')}
                ORDER BY ${orderExpr} ${directionSql}, f.file_id ${directionSql}
                LIMIT ?`
            const pageParamsWithLimit = [...pageParams, limit + 1]
            if (offset !== undefined) {
                pageSql += ' OFFSET ?'
                pageParamsWithLimit.push(offset)
            }
            const idRows = store.prepare(pageSql).all(...pageParamsWithLimit) as {
                file_id: number
            }[]
            const page = idRows.slice(0, limit).flatMap((row) => {
                const file = store.getFile(Number(row.file_id), true)
                return file === undefined ? [] : [file]
            })
            const last = page.at(-1)
            const sortValueOf = (file: AlbumFileRow): number =>
                sortKey === 'addedAt'
                    ? file.added_at
                    : sortKey === 'seq'
                      ? file.file_id
                      : (file.taken_at ?? file.added_at)
            const visibleRows = await resolvePlaceholderAssetSizes(database, page)
            return {
                items: visibleRows.map((row) => toAssetSummary(mediaSecret, row)),
                nextCursor:
                    idRows.length > limit && last
                        ? `${String(sortValueOf(last))}:${String(last.file_id)}`
                        : null,
                total: Number(totalRow?.total ?? 0),
            }
        }
        const tagText = keyword.length > 0 ? tagTextOf(store) : new Map<number, string>()
        const taggedMatches = new Set<number>()
        if (keyword.length > 0) {
            for (const file of store.listFiles({ includeDeleted: true })) {
                if (file.filename.toLowerCase().includes(keyword)) {
                    taggedMatches.add(file.file_id)
                    continue
                }
                for (const tagId of store.listFileTagIds(file.file_id)) {
                    if ((tagText.get(tagId) ?? '').includes(keyword)) {
                        taggedMatches.add(file.file_id)
                        break
                    }
                }
            }
        }
        const sort = ctx.query.sort ?? 'takenAt'
        const ascending = ctx.query.direction === 'asc'
        const sortValueOf = (file: AlbumFileRow): number =>
            sort === 'addedAt'
                ? file.added_at
                : sort === 'seq'
                  ? file.file_id
                  : (file.taken_at ?? file.added_at)
        const filtered = store
            .listFiles({ includeDeleted: true })
            .filter((file) => (trash ? file.deleted_at !== null : file.deleted_at === null))
            .filter((file) => ctx.query.favorite !== 'true' || file.favorite === 1)
            .filter((file) => matchesTagRefs(store, file.file_id, tagRefs))
            .filter((file) => keyword.length === 0 || taggedMatches.has(file.file_id))
        const total = filtered.length
        const sorted = filtered.sort((left, right) => {
            const diff = sortValueOf(left) - sortValueOf(right)
            if (diff !== 0) {
                return ascending ? diff : -diff
            }
            return ascending ? left.file_id - right.file_id : right.file_id - left.file_id
        })
        let afterCursor = sorted
        if (cursor) {
            afterCursor = sorted.filter((file) => {
                const value = sortValueOf(file)
                return ascending
                    ? value > cursor.time || (value === cursor.time && file.file_id > cursorSeq)
                    : value < cursor.time || (value === cursor.time && file.file_id < cursorSeq)
            })
        }
        const sliced =
            offset !== undefined
                ? afterCursor.slice(offset, offset + limit + 1)
                : afterCursor.slice(0, limit + 1)
        const page = sliced.slice(0, limit)
        const last = page[page.length - 1]
        const visibleRows = await resolvePlaceholderAssetSizes(database, page)
        return {
            items: visibleRows.map((row) => toAssetSummary(mediaSecret, row)),
            nextCursor:
                sliced.length > limit && last
                    ? `${String(sortValueOf(last))}:${String(last.file_id)}`
                    : null,
            total,
        }
    })

    router.on(listLibraryAssetsRoute, async (ctx) => {
        if (ctx.signal.aborted) {
            throw new AppError('UNAVAILABLE', '请求已取消')
        }
        void sweepLinkedAlbumsThrottled()
        const limit = ctx.query.limit
        const cursor = ctx.query.cursor ? decodeLibraryCursor(ctx.query.cursor) : null
        if (ctx.query.cursor && cursor === null) {
            throw new AppError('BAD_REQUEST', '图库游标格式不合法')
        }
        const tagRefs = parseTagIds(ctx.query.tagId, ctx.query.tagIds)
        const keyword = (ctx.query.search ?? '').trim().toLowerCase()
        const favoriteOnly = ctx.query.favorite === 'true'
        const pixivOnly = ctx.query.pixiv === 'true'
        if (keyword.length === 0 && !pixivOnly) {
            // 跨相册 SQL 分页：每个相册只取自己的前 limit+1 条候选，再在内存里合并排序。
            // 全局前 N 一定落在各册前 N 之内，因此不需要把整库资产读成对象再排序。
            interface LightLibraryEntry {
                readonly file: AlbumFileRow
                readonly value: number
            }
            let total = 0
            const candidates: LightLibraryEntry[] = []
            for (const album of listAlbumRecords(database)) {
                let store: ReturnType<typeof openAlbumStore>
                try {
                    store = openAlbumStore(database, album.album_id)
                } catch {
                    continue
                }
                const refs: number[] = []
                let hasInvalidRef = false
                for (const raw of tagRefs) {
                    const ref = parseTagId(raw, store.albumId)
                    if (!ref || ref.albumId !== store.albumId) {
                        hasInvalidRef = true
                        break
                    }
                    refs.push(ref.tagId)
                }
                if (hasInvalidRef) {
                    continue
                }
                const fromSql = `FROM album_files f
                    LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id`
                const conditions = ['f.album_id = ?', 'f.deleted_at IS NULL']
                const filterParams: number[] = [store.albumId]
                if (favoriteOnly) {
                    conditions.push('f.favorite = 1')
                }
                for (const tagId of refs) {
                    conditions.push(`EXISTS (
                        SELECT 1 FROM album_file_tags ft
                        WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id AND ft.tag_id = ?
                    )`)
                    filterParams.push(tagId)
                }
                const totalRow = store
                    .prepare(
                        `SELECT COUNT(*) AS total ${fromSql} WHERE ${conditions.join(' AND ')}`,
                    )
                    .get(...filterParams) as { total: number } | undefined
                total += Number(totalRow?.total ?? 0)
                const pageConditions = [...conditions]
                const pageParams: number[] = [...filterParams]
                if (cursor) {
                    pageConditions.push(
                        `(COALESCE(e.taken_at, f.added_at) < ? OR (COALESCE(e.taken_at, f.added_at) = ? AND (? < ? OR (? = ? AND f.file_id < ?))))`,
                    )
                    pageParams.push(
                        cursor.value,
                        cursor.value,
                        album.album_id,
                        cursor.albumId,
                        album.album_id,
                        cursor.albumId,
                        cursor.seq,
                    )
                }
                const rows = store
                    .prepare(
                        `SELECT f.album_id AS album_id, f.file_id AS file_id, f.storage_key AS storage_key,
                                f.mime AS mime, f.kind AS kind, f.size AS size, f.added_at AS added_at,
                                f.favorite AS favorite, f.deleted_at AS deleted_at,
                                COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
                                e.duration_ms AS duration_ms, e.sha256 AS sha256, e.phash AS phash,
                                e.taken_at AS taken_at, COALESCE(e.meta_json, '{}') AS meta_json
                         ${fromSql}
                         WHERE ${pageConditions.join(' AND ')}
                         ORDER BY COALESCE(e.taken_at, f.added_at) DESC, f.file_id DESC
                         LIMIT ?`,
                    )
                    .all(...pageParams, limit + 1) as Record<string, unknown>[]
                for (const row of rows) {
                    const file = albumFileRowFromSql(row)
                    candidates.push({ file, value: file.taken_at ?? file.added_at })
                }
            }
            candidates.sort(
                (left, right) =>
                    right.value - left.value ||
                    right.file.album_id - left.file.album_id ||
                    right.file.file_id - left.file.file_id,
            )
            const sliced = candidates.slice(0, limit + 1)
            const page = sliced.slice(0, limit)
            const last = page.at(-1)
            const visibleRows = await resolvePlaceholderAssetSizes(
                database,
                page.map((entry) => entry.file),
            )
            return {
                items: visibleRows.map((row) => toAssetSummary(mediaSecret, row)),
                nextCursor:
                    sliced.length > limit && last
                        ? `${LIBRARY_CURSOR_VERSION}:${String(last.value)}:${String(last.file.album_id)}:${String(last.file.file_id)}`
                        : null,
                total,
            }
        }
        interface LibraryEntry {
            readonly file: AlbumFileRow
            readonly value: number
        }
        let entries: LibraryEntry[] = []
        for (const album of listAlbumRecords(database)) {
            let store: ReturnType<typeof openAlbumStore>
            try {
                store = openAlbumStore(database, album.album_id)
            } catch {
                continue
            }
            if (keyword.length === 0) {
                // 无关键词的图库列表：过滤与字段投影都走 SQL，不再为每个相册把全部资产读成完整对象。
                const refs: number[] = []
                let hasInvalidRef = false
                for (const raw of tagRefs) {
                    const ref = parseTagId(raw, store.albumId)
                    if (!ref || ref.albumId !== store.albumId) {
                        hasInvalidRef = true
                        break
                    }
                    refs.push(ref.tagId)
                }
                if (hasInvalidRef) {
                    continue
                }
                const conditions = ['f.album_id = ?', 'f.deleted_at IS NULL']
                const params: number[] = [store.albumId]
                if (favoriteOnly) {
                    conditions.push('f.favorite = 1')
                }
                for (const tagId of refs) {
                    conditions.push(`EXISTS (
                        SELECT 1 FROM album_file_tags ft
                        WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id AND ft.tag_id = ?
                    )`)
                    params.push(tagId)
                }
                const rows = store
                    .prepare(
                        `SELECT f.album_id AS album_id, f.file_id AS file_id, f.storage_key AS storage_key,
                                f.mime AS mime, f.kind AS kind, f.size AS size, f.added_at AS added_at,
                                f.favorite AS favorite, f.deleted_at AS deleted_at,
                                COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
                                e.duration_ms AS duration_ms, e.sha256 AS sha256, e.phash AS phash,
                                e.taken_at AS taken_at, COALESCE(e.meta_json, '{}') AS meta_json
                         FROM album_files f
                         LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id
                         WHERE ${conditions.join(' AND ')}`,
                    )
                    .all(...params) as Record<string, unknown>[]
                for (const row of rows) {
                    const file = albumFileRowFromSql(row)
                    if (pixivOnly && !/\d+_p\d+/.test(file.filename)) {
                        continue
                    }
                    entries.push({ file, value: file.taken_at ?? file.added_at })
                }
                continue
            }
            let tagText: Map<number, string> | null = null
            const searchable = keyword.length > 0
            const files = store.listFiles({ includeDeleted: false })
            for (const file of files) {
                if (favoriteOnly && file.favorite !== 1) {
                    continue
                }
                if (pixivOnly && !/\d+_p\d+/.test(file.filename)) {
                    continue
                }
                if (!matchesTagRefs(store, file.file_id, tagRefs)) {
                    continue
                }
                if (searchable) {
                    let matched = file.filename.toLowerCase().includes(keyword)
                    if (!matched) {
                        if (tagText === null) {
                            tagText = tagTextOf(store)
                        }
                        for (const tagId of store.listFileTagIds(file.file_id)) {
                            if ((tagText.get(tagId) ?? '').includes(keyword)) {
                                matched = true
                                break
                            }
                        }
                    }
                    if (!matched) {
                        continue
                    }
                }
                entries.push({ file, value: file.taken_at ?? file.added_at })
            }
        }
        const total = entries.length
        entries.sort(
            (left, right) =>
                right.value - left.value ||
                right.file.album_id - left.file.album_id ||
                right.file.file_id - left.file.file_id,
        )
        if (cursor) {
            entries = entries.filter(({ file, value }) => {
                return (
                    value < cursor.value ||
                    (value === cursor.value &&
                        (file.album_id < cursor.albumId ||
                            (file.album_id === cursor.albumId && file.file_id < cursor.seq)))
                )
            })
        }
        const sliced = entries.slice(0, limit + 1)
        const page = sliced.slice(0, limit)
        const last = page[page.length - 1]
        const visibleRows = await resolvePlaceholderAssetSizes(
            database,
            page.map((entry) => entry.file),
        )
        return {
            items: visibleRows.map((row) => toAssetSummary(mediaSecret, row)),
            nextCursor:
                sliced.length > limit && last
                    ? `${LIBRARY_CURSOR_VERSION}:${String(last.value)}:${String(last.file.album_id)}:${String(last.file.file_id)}`
                    : null,
            total,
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
        return toAssetSummary(mediaSecret, row)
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
            const detected = await probeVideoFile(context.filePath, resolveFfmpegPath()).catch(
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

    const MAX_CONCURRENT_THUMB_GEN = 6
    /** 大档缩略图解码内存更高：单独限 2 路并发，避免多张大图同时打满内存。 */
    const MAX_CONCURRENT_LARGE_THUMB_GEN = 2
    let activeThumbGen = 0
    let activeLargeThumbGen = 0
    const thumbGenWaiters: Array<() => void> = []
    const largeThumbGenWaiters: Array<() => void> = []

    async function withThumbGenSlot<T>(task: () => Promise<T>): Promise<T> {
        if (activeThumbGen >= MAX_CONCURRENT_THUMB_GEN) {
            await new Promise<void>((resolve) => {
                thumbGenWaiters.push(resolve)
            })
        } else {
            activeThumbGen += 1
        }
        try {
            return await task()
        } finally {
            const next = thumbGenWaiters.shift()
            if (next) {
                next()
            } else {
                activeThumbGen -= 1
            }
        }
    }

    /**
     * 限制 1024 及以上档位的并发解码数。
     *
     * @param task 生成任务
     * @returns 任务结果
     */
    async function withLargeThumbGenSlot<T>(task: () => Promise<T>): Promise<T> {
        if (activeLargeThumbGen >= MAX_CONCURRENT_LARGE_THUMB_GEN) {
            await new Promise<void>((resolve) => {
                largeThumbGenWaiters.push(resolve)
            })
        } else {
            activeLargeThumbGen += 1
        }
        try {
            return await task()
        } finally {
            const next = largeThumbGenWaiters.shift()
            if (next) {
                next()
            } else {
                activeLargeThumbGen -= 1
            }
        }
    }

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
            const run = async (): Promise<ProtocolThumbResult | null> =>
                withThumbGenSlot(async () => {
                    try {
                        if (isAborted()) {
                            return null
                        }
                        const limitBytes =
                            getSettingsStore(options.dataDir).get(
                                'browsing.thumbnailCacheLimitGb',
                            ) *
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
                        const fingerprint =
                            file.sha256 ?? `${file.storage_key}:${String(file.size)}`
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
                })
            return size >= 1024 ? withLargeThumbGenSlot(run) : run()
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
            if (existsSync(newPath)) {
                throw new AppError('CONFLICT', '同名文件已存在')
            }
            if (!existsSync(oldPath)) {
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
        invalidateMediaUrlCache()
        invalidateTotalCache()
        libraryEvents.assetField(ctx.params.albumId, ctx.params.seq)
        return toAssetSummary(
            mediaSecret,
            getAssetRow(database, ctx.params.albumId, ctx.params.seq)!,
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
        invalidateMediaUrlCache()
        const row = getAssetRow(database, ctx.params.albumId, ctx.params.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        const root = albumRootPathOf(database, ctx.params.albumId)
        if (root) {
            refreshAlbumCounts(ctx.params.albumId, root)
        }
        return toAssetSummary(mediaSecret, row)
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
        return toAssetSummary(mediaSecret, row)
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
            invalidateMediaUrlCache()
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
        // 只为选中的资产逐个按主键确认仍在库，不再为一次批量收藏读完整册资产。
        const alive = [...new Set(ctx.body.seqs)]
            .filter((seq) => store.getFile(seq, false) !== undefined)
            .sort((left, right) => left - right)
        store.transaction(() => {
            for (const seq of alive) {
                store.updateFile(seq, { favorite })
            }
        })
        if (ctx.body.action === 'favorite' || ctx.body.action === 'unfavorite') {
            for (const seq of alive) {
                libraryEvents.assetField(ctx.params.albumId, seq)
            }
        }
        return { affected: alive.length }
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
