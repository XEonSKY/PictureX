import { statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import {
    AppError,
    batchAssetsRoute,
    copyAssetToAlbumRoute,
    deleteAssetRoute,
    favoriteAssetRoute,
    getAssetFrameRoute,
    getAssetInfoRoute,
    getAssetMediaRoute,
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
    findSimilarAssetsRoute,
} from '@picturex/contracts'
import { signFileUrl } from '@picturex/contracts/signing'
import { buildMediaUrl, getAssetRow, isHeicFilename, toAssetSummary } from '../asset-rows'
import { type AssetRow } from '../asset-rows'
import { unbindAsset } from '@picturex/core/album/linked'
import { resolveInsideRoot } from '@picturex/core/utils'
import { emit } from '@picturex/core/hooks'
import { type AppDatabase } from '@picturex/core/db'
import { assertValidAssetFilename } from '../helpers'
import { searchAlbumSemantics } from '../vector'
import { findSimilarAssets, resolveSimilarReason } from '../vector/similar'
import { readThumbForProtocol, resolveThumbForProtocol } from '@picturex/core/media/thumbs/read'
import { putThumb, type ThumbSize } from '@picturex/core/media/thumbs/cache'
import { renderThumbnail } from '@picturex/core/media/image'
import { deleteAssets, purgeAlbumTrash, restoreAssets } from '@picturex/core/media/trash'
import { copyAssetToAlbum, rewriteAsset } from '@picturex/core/media/asset-write'
import { getOrCreateMachineId } from '@picturex/core/id'
import { resolveFfmpegPath } from '@picturex/core/media'
import {
    VideoTranscodeQueue,
    probeVideoFile,
    resolvePlaybackMode,
    transcodeAudioArgs,
    transcodeCachePath,
    transcodeContainerArgs,
    transcodeFingerprint,
} from '@picturex/core/media/video'
import { type VideoEncoderChoice, type VideoProbe } from '@picturex/core/media/video'
import { renderVideoFrame } from '@picturex/core/media/video/frame'
import { applyAssetTags, getAssetTags } from '@picturex/core/tags'
import { syncAlbumAsset, syncAlbumAssets, syncAlbumTags } from '@picturex/core/album'
import { type Router } from '@picturex/contracts'

/**
 * 资产查询、媒体读取、编辑、标签与相似检索路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface AssetRouteDeps {
    database: AppDatabase
    mediaSecret: string
    options: { dataDir: string }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    mediaCacheRoot: string
    videoProbeCache: Map<string, VideoProbe>
    chromiumPlayableContainers: Set<string>
    videoEncoder: VideoEncoderChoice
    videoTranscodeQueue: VideoTranscodeQueue
    resolveAssetFile: (
        rootPath: string,
        kind: string,
        storageKey: string,
    ) => { base: string; path: string }
    readCachedTotal: (key: string, compute: () => number) => number
    /** 写操作后清空列表总数缓存，避免 3 秒内仍显示旧总数 */
    invalidateTotalCache: () => void
    sweepLinkedAlbumsThrottled: () => Promise<void>
    refreshAlbumCounts: (albumId: string, albumRoot: string) => void
    tagAssetsInBatch: (
        albumId: string,
        seqs: number[],
        tagIds: string[],
        mode: 'add' | 'remove' | 'replace',
    ) => number
    renameAssetsInBatch: (
        albumId: string,
        seqs: number[],
        template: { prefix: string; start: number; pad: number },
    ) => number
    albumRootPathOf: (database: AppDatabase, albumId: string) => string | null
    decodeCursor: (cursor: string) => { time: number; key: string } | null
    decodeLibraryCursor: (cursor: string) => { value: number; albumId: string; seq: number } | null
    LIBRARY_CURSOR_VERSION: string
    parseTagIds: (tagId: string | undefined, tagIds: string | undefined) => string[]
    escapeLike: (value: string) => string
}

/**
 * 读取原图的色彩空间标签。
 *
 * 只读取文件头元数据，不做任何色彩校正。ICC 配置文件存在时加 `ICC ·` 前缀，
 * 与仅靠像素推断的空间区分；文件缺失、格式不支持或解码失败一律返回 null。
 *
 * @param filePath 原图绝对路径
 * @returns 可读标签（如 sRGB、ICC · cmyk、b-w）；无法判断时为 null
 */
async function readColorSpaceLabel(filePath: string): Promise<string | null> {
    try {
        // sharp 体积较大，动态载入，避免拖慢引擎启动。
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
 * 注册资产查询、媒体读取、编辑、标签与相似检索路由。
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
        mediaCacheRoot,
        videoProbeCache,
        chromiumPlayableContainers,
        videoEncoder,
        videoTranscodeQueue,
        resolveAssetFile,
        readCachedTotal,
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
        escapeLike,
    } = deps

    router.get(listAssetsRoute, async (ctx) => {
        // 回收站不参与语义检索：向量只覆盖库内活动资产，混在一起会召回已删除的图。
        if (ctx.query.semantic === 'true' && ctx.query.search && ctx.query.trash !== 'true') {
            const limit = ctx.query.limit
            const semantic = await searchAlbumSemantics({
                database,
                dataDir: options.dataDir,
                albumId: ctx.params.albumId,
                query: ctx.query.search,
                limit,
            })
            if (semantic.hits.length === 0) {
                return {
                    items: [],
                    nextCursor: null,
                    total: 0,
                    scores: {},
                    ...(semantic.translatedQuery
                        ? { translatedQuery: semantic.translatedQuery }
                        : {}),
                }
            }
            const placeholders = semantic.hits.map(() => '?').join(', ')
            // 语义命中只决定候选集合，收藏与标签筛选仍要叠加，否则搜索页会显示不匹配的图。
            const semanticFilters = [
                'album_id = ?',
                'deleted_at IS NULL',
                `seq IN (${placeholders})`,
            ]
            const semanticArgs: (string | number)[] = [
                ctx.params.albumId,
                ...semantic.hits.map((hit) => hit.seq),
            ]
            if (ctx.query.favorite === 'true') {
                semanticFilters.push('favorite = 1')
            }
            for (const tagId of parseTagIds(ctx.query.tagId, ctx.query.tagIds)) {
                semanticFilters.push(
                    `EXISTS (SELECT 1 FROM asset_tags t WHERE t.album_id = assets.album_id
                        AND t.asset_seq = assets.seq AND t.tag_id = ?)`,
                )
                semanticArgs.push(tagId)
            }
            const rows = database
                .prepare(
                    `SELECT global_id, album_id, seq, filename, kind, width, height, size,
                             taken_at, added_at, deleted_at, favorite, 0 AS sort_value
                      FROM assets
                      WHERE ${semanticFilters.join(' AND ')}`,
                )
                .all(...semanticArgs) as unknown as AssetRow[]
            const bySeq = new Map(rows.map((row) => [row.seq, row]))
            const items = semantic.hits
                .map((hit) => bySeq.get(hit.seq))
                .filter((row): row is AssetRow => row !== undefined)
                .map((row) => toAssetSummary(mediaSecret, row))
            return {
                items,
                nextCursor: null,
                // 语义分支没有游标分页，命中行数即完整结果集大小。
                total: items.length,
                scores: semantic.scores,
                ...(semantic.translatedQuery ? { translatedQuery: semantic.translatedQuery } : {}),
            }
        }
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
        const trash = ctx.query.trash === 'true'
        const sortColumn =
            ctx.query.sort === 'addedAt'
                ? 'added_at'
                : ctx.query.sort === 'seq'
                  ? 'seq'
                  : 'COALESCE(taken_at, added_at)'
        const ascending = ctx.query.direction === 'asc'
        const direction = ascending ? 'ASC' : 'DESC'
        const comparison = ascending ? '>' : '<'

        const filters = ['album_id = ?', trash ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL']
        const params: (string | number)[] = [ctx.params.albumId]
        if (ctx.query.favorite === 'true') {
            filters.push('favorite = 1')
        }
        for (const tagId of parseTagIds(ctx.query.tagId, ctx.query.tagIds)) {
            filters.push(
                `EXISTS (SELECT 1 FROM asset_tags t WHERE t.album_id = assets.album_id
                    AND t.asset_seq = assets.seq AND t.tag_id = ?)`,
            )
            params.push(tagId)
        }
        if (ctx.query.search) {
            // 文件名与标签名一起搜：用户常常记得标签却记不住文件名。
            const pattern = `%${escapeLike(ctx.query.search)}%`
            filters.push(
                `(filename LIKE ? ESCAPE '\\' COLLATE NOCASE
                  OR EXISTS (SELECT 1 FROM asset_tags st
                             JOIN global_tags sg ON sg.id = st.tag_id
                             WHERE st.album_id = assets.album_id AND st.asset_seq = assets.seq
                               AND (sg.name LIKE ? ESCAPE '\\' COLLATE NOCASE
                                    OR sg.display_name LIKE ? ESCAPE '\\' COLLATE NOCASE)))`,
            )
            params.push(pattern, pattern, pattern)
        }
        const where = filters.join(' AND ')
        const columns = `global_id, album_id, seq, filename, kind, width, height, size,
            taken_at, added_at, favorite, ${sortColumn} AS sort_value`
        const order = `ORDER BY ${sortColumn} ${direction}, seq ${direction}`
        // 偏移访问只用于「滚动条直接跳到目标区域」：一次取一页，跳过前缀由 SQLite 完成，
        // 索引与排序键一致时跳过代价很低，不必逐页把中间结果全取回来。
        const sql =
            offset !== undefined
                ? `SELECT ${columns} FROM assets WHERE ${where} ${order} LIMIT ? OFFSET ?`
                : cursor
                  ? `SELECT ${columns} FROM assets WHERE ${where}
                 AND (${sortColumn} ${comparison} ? OR (${sortColumn} = ? AND seq ${comparison} ?))
                 ${order} LIMIT ?`
                  : `SELECT ${columns} FROM assets WHERE ${where} ${order} LIMIT ?`
        const args =
            offset !== undefined
                ? [...params, limit + 1, offset]
                : cursor
                  ? [...params, cursor.time, cursor.time, cursorSeq, limit + 1]
                  : [...params, limit + 1]
        const rows = database.prepare(sql).all(...args) as unknown as AssetRow[]
        // 总数与列表共用同一 where（不含游标条件），对收藏/标签/搜索过滤同样生效。
        const total = readCachedTotal(`${where}:${JSON.stringify(params)}`, () => {
            const row = database
                .prepare(`SELECT COUNT(*) AS c FROM assets WHERE ${where}`)
                .get(...params) as { c: number } | undefined
            return row?.c ?? 0
        })

        const page = rows.slice(0, limit)
        const last = page[page.length - 1]
        return {
            items: page.map((row) => toAssetSummary(mediaSecret, row)),
            nextCursor:
                rows.length > limit && last && last.sort_value !== undefined
                    ? `${String(last.sort_value)}:${String(last.seq)}`
                    : null,
            total,
        }
    })

    router.get(listLibraryAssetsRoute, async (ctx) => {
        // 关联相册清理可能扫描数万条文件：放到后台分块执行，不让图库首屏等它。
        void sweepLinkedAlbumsThrottled()
        const limit = ctx.query.limit
        // 游标只在本次会话内产生，格式不合法说明调用方有 bug；直接拒绝而不是静默从头翻页。
        const cursor = ctx.query.cursor ? decodeLibraryCursor(ctx.query.cursor) : null
        if (ctx.query.cursor && cursor === null) {
            throw new AppError('BAD_REQUEST', '图库游标格式不合法')
        }
        const filters = ['deleted_at IS NULL']
        const params: (string | number)[] = []
        if (ctx.query.favorite === 'true') {
            filters.push('favorite = 1')
        }
        for (const tagId of parseTagIds(ctx.query.tagId, ctx.query.tagIds)) {
            filters.push(
                `EXISTS (SELECT 1 FROM asset_tags t WHERE t.album_id = assets.album_id
                    AND t.asset_seq = assets.seq AND t.tag_id = ?)`,
            )
            params.push(tagId)
        }
        if (ctx.query.search) {
            // 与相册搜索同一口径：文件名或标签名命中即可。
            const pattern = `%${escapeLike(ctx.query.search)}%`
            filters.push(
                `(filename LIKE ? ESCAPE '\\' COLLATE NOCASE
                  OR EXISTS (SELECT 1 FROM asset_tags st
                             JOIN global_tags sg ON sg.id = st.tag_id
                             WHERE st.album_id = assets.album_id AND st.asset_seq = assets.seq
                               AND (sg.name LIKE ? ESCAPE '\\' COLLATE NOCASE
                                    OR sg.display_name LIKE ? ESCAPE '\\' COLLATE NOCASE)))`,
            )
            params.push(pattern, pattern, pattern)
        }
        if (ctx.query.pixiv === 'true') {
            // Pixiv 文件名形如 137908205_p0.jpg：SQLite 没有正则，这里用 GLOB 粗筛，
            // 渲染层再用提取器精确判定，宁可多筛几张也不要漏。
            filters.push("filename GLOB '*[0-9]_p[0-9]*'")
        }
        const where = filters.join(' AND ')
        const sortExpression = 'COALESCE(taken_at, added_at)'
        const columns = `global_id, album_id, seq, filename, kind, width, height, size,
            taken_at, added_at, deleted_at, favorite, ${sortExpression} AS sort_value`
        // 排序键必须全库唯一：seq 只在相册内自增，因此用「排序值 → 相册 ID → 序号」三级比较。
        const order = `ORDER BY ${sortExpression} DESC, album_id DESC, seq DESC`
        const sql = cursor
            ? `SELECT ${columns} FROM assets WHERE ${where}
                 AND (${sortExpression} < ?
                      OR (${sortExpression} = ? AND (album_id < ? OR (album_id = ? AND seq < ?))))
                 ${order} LIMIT ?`
            : `SELECT ${columns} FROM assets WHERE ${where} ${order} LIMIT ?`
        const args = cursor
            ? [
                  ...params,
                  cursor.value,
                  cursor.value,
                  cursor.albumId,
                  cursor.albumId,
                  cursor.seq,
                  limit + 1,
              ]
            : [...params, limit + 1]
        const rows = database.prepare(sql).all(...args) as unknown as AssetRow[]
        // 全局库与相册列表一致：总数只受过滤条件约束，与游标分页无关。
        const total = readCachedTotal(`${where}:${JSON.stringify(params)}`, () => {
            const row = database
                .prepare(`SELECT COUNT(*) AS c FROM assets WHERE ${where}`)
                .get(...params) as { c: number } | undefined
            return row?.c ?? 0
        })
        const page = rows.slice(0, limit)
        const last = page[page.length - 1]
        return {
            items: page.map((row) => toAssetSummary(mediaSecret, row)),
            nextCursor:
                rows.length > limit && last && last.sort_value !== undefined
                    ? [
                          LIBRARY_CURSOR_VERSION,
                          String(last.sort_value),
                          last.album_id,
                          String(last.seq),
                      ].join(':')
                    : null,
            total,
        }
    })

    router.patch(favoriteAssetRoute, (ctx) => {
        const updated = database
            .prepare(
                'UPDATE assets SET favorite = ? WHERE album_id = ? AND seq = ? AND deleted_at IS NULL',
            )
            .run(ctx.body.favorite ? 1 : 0, ctx.params.albumId, ctx.params.seq)
        if (Number(updated.changes) === 0) {
            throw new AppError('NOT_FOUND', '资产不在库中或已移入回收站')
        }
        const row = getAssetRow(database, ctx.params.albumId, ctx.params.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        syncAlbumAsset(database, ctx.params.albumId, ctx.params.seq)
        invalidateTotalCache()
        emit('asset.field', {
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            field: 'favorite',
            value: ctx.body.favorite,
        })
        return toAssetSummary(mediaSecret, row)
    })

    router.delete(deleteAssetRoute, async (ctx) => {
        const album = database
            .prepare('SELECT kind FROM albums WHERE id = ?')
            .get(ctx.params.albumId) as { kind: string } | undefined
        if (album?.kind === 'linked') {
            // 关联与散装相册只登记路径：「移除」就是解绑，记录直接硬删除，磁盘上的文件不动。
            const row = database
                .prepare(
                    'SELECT seq FROM assets WHERE album_id = ? AND seq = ? AND deleted_at IS NULL',
                )
                .get(ctx.params.albumId, ctx.params.seq) as { seq: number } | undefined
            if (!row) {
                throw new AppError('NOT_FOUND', '资产不存在')
            }
            unbindAsset(database, ctx.params.albumId, ctx.params.seq)
            syncAlbumAsset(database, ctx.params.albumId, ctx.params.seq)
            invalidateTotalCache()
            const root = albumRootPathOf(database, ctx.params.albumId)
            if (root) {
                refreshAlbumCounts(ctx.params.albumId, root)
            }
            // 关联相册同样要广播：其他视图靠事件移除卡片，不能等下一次轮询。
            emit('asset.deleted', { albumId: ctx.params.albumId, seq: ctx.params.seq })
            return { albumId: ctx.params.albumId, seq: ctx.params.seq }
        }
        const result = await deleteAssets({
            database,
            albumId: ctx.params.albumId,
            seqs: [ctx.params.seq],
        })
        if (result.deleted === 0) {
            throw new AppError('NOT_FOUND', '资产不存在或已在回收站')
        }
        invalidateTotalCache()
        emit('asset.deleted', { albumId: ctx.params.albumId, seq: ctx.params.seq })
        return { albumId: ctx.params.albumId, seq: ctx.params.seq }
    })

    router.post(restoreAssetRoute, async (ctx) => {
        const result = await restoreAssets({
            database,
            albumId: ctx.params.albumId,
            seqs: [ctx.params.seq],
        })
        if (result.restored === 0) {
            throw new AppError('NOT_FOUND', '回收站中没有该资产')
        }
        invalidateTotalCache()
        const row = getAssetRow(database, ctx.params.albumId, ctx.params.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        emit('asset.restored', { albumId: ctx.params.albumId, seq: ctx.params.seq })
        return toAssetSummary(mediaSecret, row)
    })

    router.delete(purgeTrashRoute, async (ctx) => {
        const result = await purgeAlbumTrash({
            database,
            albumId: ctx.params.albumId,
            seqs: ctx.body.seqs,
            dataDir: options.dataDir,
        })
        if (result.removed > 0) {
            invalidateTotalCache()
            emit('asset.purged', { albumId: ctx.params.albumId, seqs: result.seqs })
        }
        return result
    })

    router.get(getAssetInfoRoute, async (ctx) => {
        const row = database
            .prepare(
                `SELECT assets.global_id AS global_id, assets.album_id AS album_id,
                    assets.seq AS seq, assets.filename AS filename, assets.ext AS ext,
                    assets.mime AS mime, assets.kind AS kind, assets.size AS size,
                    assets.width AS width, assets.height AS height, assets.sha256 AS sha256,
                    assets.phash AS phash, assets.taken_at AS taken_at,
                    assets.added_at AS added_at, assets.meta_json AS meta_json,
                    assets.storage_key AS storage_key, albums.root_path AS root_path,
                    albums.kind AS album_kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ?`,
            )
            .get(ctx.params.albumId, ctx.params.seq) as
            | {
                  global_id: string
                  album_id: string
                  seq: number
                  filename: string
                  ext: string
                  mime: string
                  kind: string
                  size: number
                  width: number
                  height: number
                  sha256: string | null
                  phash: string | null
                  taken_at: number | null
                  added_at: number
                  meta_json: string
                  storage_key: string
                  root_path: string
                  album_kind: string
              }
            | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        let meta: unknown
        try {
            meta = JSON.parse(row.meta_json) as unknown
        } catch {
            meta = {}
        }
        // 色彩空间只用于详情展示；路径解析或探测失败都退化为 null，不影响其它字段。
        let colorSpace: string | null = null
        if (row.kind === 'image' && row.root_path.length > 0 && row.storage_key.length > 0) {
            try {
                const { path: filePath } = resolveAssetFile(
                    row.root_path,
                    row.album_kind,
                    row.storage_key,
                )
                colorSpace = await readColorSpaceLabel(filePath)
            } catch {
                colorSpace = null
            }
        }
        return {
            id: row.global_id,
            albumId: row.album_id,
            seq: row.seq,
            filename: row.filename,
            ext: row.ext,
            mime: row.mime,
            kind: row.kind === 'video' ? ('video' as const) : ('image' as const),
            size: row.size,
            width: row.width,
            height: row.height,
            sha256: row.sha256,
            phash: row.phash,
            takenAt: row.taken_at,
            addedAt: row.added_at,
            meta,
            // 原图走签名媒体的 original 变体，查看器据此显示真实原图而不是缩略图。
            originalUrl: buildMediaUrl(mediaSecret, row.album_id, row.seq, 'original'),
            // Chromium 无法解码 HEIC/HEIF，这类资产额外提供 JPEG 预览地址。
            previewUrl: isHeicFilename(row.filename)
                ? buildMediaUrl(mediaSecret, row.album_id, row.seq, 'preview')
                : null,
            colorSpace,
        }
    })

    router.get(getAssetFrameRoute, async (ctx) => {
        const row = database
            .prepare(
                `SELECT assets.kind AS kind, assets.sha256 AS sha256,
                    assets.duration_ms AS duration_ms, assets.storage_key AS storage_key,
                    albums.root_path AS root_path, albums.kind AS album_kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ?`,
            )
            .get(ctx.params.albumId, ctx.params.seq) as
            | {
                  kind: string
                  sha256: string | null
                  duration_ms: number | null
                  storage_key: string
                  root_path: string
                  album_kind: string
              }
            | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        if (row.kind !== 'video') {
            throw new AppError('BAD_REQUEST', '该资产不是视频')
        }
        if (row.root_path.length === 0) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        const { path: filePath } = resolveAssetFile(row.root_path, row.album_kind, row.storage_key)
        const durationMs = row.duration_ms ?? 0
        if (durationMs > 0 && ctx.query.t > durationMs + 1000) {
            throw new AppError('BAD_REQUEST', '时间点超出视频时长')
        }
        // 抽帧结果落在 cache/video-frame 下，复用 pxfile 签名协议，不新增协议。
        const framePath = await renderVideoFrame({
            dataDir: options.dataDir,
            sourcePath: filePath,
            sha256: row.sha256,
            durationMs,
            timeMs: ctx.query.t,
            width: ctx.query.w,
        })
        return { url: signFileUrl(mediaSecret, framePath, 6 * 60 * 60_000) }
    })

    router.get(getAssetMediaRoute, async (ctx) => {
        const row = database
            .prepare(
                `SELECT assets.storage_key AS storage_key, assets.mime AS mime,
                    albums.root_path AS root_path, albums.kind AS kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ?`,
            )
            .get(ctx.params.albumId, ctx.params.seq) as
            { storage_key: string; mime: string; root_path: string; kind: string } | undefined
        if (!row || row.root_path.length === 0) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        const { base, path: filePath } = resolveAssetFile(row.root_path, row.kind, row.storage_key)
        // 再做一次真实路径校验：相册目录内的符号链接不能把读取引到媒体根之外。
        const realPath = await resolveInsideRoot(base, filePath)
        if (!realPath) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        return { root: base, path: realPath, mime: row.mime || 'application/octet-stream' }
    })

    router.get(getAssetVideoRoute, async (ctx) => {
        const row = database
            .prepare(
                `SELECT assets.kind AS kind, assets.sha256 AS sha256, assets.duration_ms AS duration_ms,
                    assets.storage_key AS storage_key, albums.root_path AS root_path,
                    albums.kind AS album_kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ?`,
            )
            .get(ctx.params.albumId, ctx.params.seq) as
            | {
                  kind: string
                  sha256: string | null
                  duration_ms: number | null
                  storage_key: string
                  root_path: string
                  album_kind: string
              }
            | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        if (row.kind !== 'video') {
            throw new AppError('BAD_REQUEST', '该资产不是视频')
        }
        if (row.root_path.length === 0) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        const { path: filePath } = resolveAssetFile(row.root_path, row.album_kind, row.storage_key)
        /** 探测缓存键带上大小与修改时间，文件被替换后自动失效。 */
        const fileStat = (() => {
            try {
                return statSync(filePath)
            } catch {
                throw new AppError('NOT_FOUND', '媒体文件不存在')
            }
        })()
        const probeKey = `${filePath}:${String(fileStat.size)}:${String(fileStat.mtimeMs)}`
        let probe: VideoProbe | null | undefined = videoProbeCache.get(probeKey)
        if (!probe) {
            probe = await probeVideoFile(filePath, resolveFfmpegPath()).catch(
                (): VideoProbe | null => null,
            )
            if (probe) {
                // 只保留最近 32 条，文件被替换后键自然失效。
                if (videoProbeCache.size >= 32) {
                    const oldest = videoProbeCache.keys().next().value
                    if (oldest !== undefined) {
                        videoProbeCache.delete(oldest)
                    }
                }
                videoProbeCache.set(probeKey, probe)
            }
        }
        if (!probe) {
            /*
             * 探测不可用（例如没装 ffmpeg/ffprobe 的开发环境）不应让整个视频打不开：
             * 容器本身浏览器就能解码时，直接把原文件交给播放器，
             * 时长与尺寸由播放器从元数据里读，转码相关能力自然降级。
             */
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
            }
        }
        // 缓存键：源内容哈希 + 转码参数指纹（含编码器名），换编码器后旧结果自然失效。
        const sourceHash =
            row.sha256 ??
            createHash('sha256')
                .update(`${filePath}:${String(fileStat.size)}`)
                .digest('hex')
        const encoder = videoEncoder
        const fingerprint = transcodeFingerprint(
            [
                ...encoder.args,
                ...(probe.audioCodec === null ? ['-an'] : transcodeAudioArgs),
                ...transcodeContainerArgs,
            ],
            encoder.name,
        )
        const outputPath = transcodeCachePath(mediaCacheRoot, sourceHash, fingerprint)
        const state = videoTranscodeQueue.prepare({
            cacheKey: `${sourceHash}-${fingerprint}`,
            sourcePath: filePath,
            outputPath,
            durationMs,
            hasAudio: probe.audioCodec !== null,
            encoder,
        })
        if (state.status === 'failed') {
            throw new AppError('UNAVAILABLE', state.error ?? '视频转码失败')
        }
        const prepared = state.status === 'done'
        return {
            playable: prepared,
            mode: 'transcoded' as const,
            // pxfile 协议按签名放行 cache 目录中的 mp4，主进程无需改协议实现。
            url: prepared ? signFileUrl(mediaSecret, state.outputPath, 6 * 60 * 60_000) : '',
            width: probe.width,
            height: probe.height,
            durationMs,
            codec: probe.videoCodec,
            audioCodec,
            prepared,
            progress: prepared ? 1 : state.progress,
        }
    })

    /**
     * 按需生成小档位缩略图。
     *
     * 只处理 64/256 两档图片资产：首屏网格缺图时直接渲染一次并写入 pack，
     * 既不等后台预热，也不会回落到原图解码。失败按 404 处理。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @param sizeParam 请求档位
     * @returns 缩略图读取结果；无法生成时为 null
     */
    async function generateSmallThumb(albumId: string, seq: number, sizeParam: ThumbSize) {
        if (sizeParam !== 64 && sizeParam !== 256) {
            return null
        }
        const size = sizeParam
        const row = database
            .prepare(
                `SELECT assets.storage_key AS storage_key, assets.kind AS kind,
                        assets.sha256 AS sha256, assets.size AS size,
                        albums.root_path AS root_path, albums.kind AS album_kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ? AND assets.deleted_at IS NULL`,
            )
            .get(albumId, seq) as
            | {
                  storage_key: string
                  kind: string
                  sha256: string | null
                  size: number
                  root_path: string
                  album_kind: string
              }
            | undefined
        if (!row || row.kind !== 'image' || row.root_path.length === 0) {
            return null
        }
        const cacheRoot = join(options.dataDir, 'cache')
        try {
            const file = resolveAssetFile(row.root_path, row.album_kind, row.storage_key)
            const data = await renderThumbnail(file.path, size)
            putThumb({
                database,
                cacheRoot,
                albumId,
                assetSeq: seq,
                size,
                data,
                // 指纹只表达内容版本：没有 sha256 时用「存储键 + 大小」，
                // 不能用生成时刻，否则同一张图每次生成都会写入不同版本。
                fingerprint: row.sha256 ?? `${row.storage_key}:${String(row.size)}`,
            })
            return readThumbForProtocol(database, cacheRoot, albumId, seq, size)
        } catch {
            return null
        }
    }
    router.get(getAssetThumbnailRoute, async (ctx) => {
        const cacheRoot = join(options.dataDir, 'cache')
        if (ctx.query.meta === 'true') {
            const meta = resolveThumbForProtocol(
                database,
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
        let result = readThumbForProtocol(
            database,
            cacheRoot,
            ctx.params.albumId,
            ctx.params.seq,
            ctx.params.size,
        )
        if (!result) {
            // 小档位缺失时按需生成一次：首屏不必等预热任务，也不会回落到原图解码。
            result = await generateSmallThumb(
                ctx.params.albumId,
                Number(ctx.params.seq),
                ctx.params.size,
            )
        }
        if (!result) {
            throw new AppError('NOT_FOUND', '缩略图尚未生成')
        }
        return {
            // 直接传字节，避免 base64 的 33% 膨胀与两次编解码。
            bytes: result.data,
            revision: result.revision,
            fallback: result.fallback,
            size: ctx.params.size,
        }
    })

    router.patch(renameAssetRoute, (ctx) => {
        const filename = ctx.body.filename
        // 单条与批量重命名共用同一套字符约束，避免两条入口对控制字符的判定不一致。
        assertValidAssetFilename(filename)
        const updated = database
            .prepare(
                `UPDATE assets SET filename = ?
                 WHERE album_id = ? AND seq = ? AND deleted_at IS NULL`,
            )
            .run(filename, ctx.params.albumId, ctx.params.seq)
        if (Number(updated.changes) === 0) {
            throw new AppError('NOT_FOUND', '资产不存在或已移入回收站')
        }
        // 文件名同步进相册库：换机或从相册库恢复时不能拿到旧名字。
        syncAlbumAsset(database, ctx.params.albumId, ctx.params.seq)
        const row = getAssetRow(database, ctx.params.albumId, ctx.params.seq)
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        return toAssetSummary(mediaSecret, row)
    })

    router.post(rewriteAssetRoute, async (ctx) => {
        await rewriteAsset({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            dataUrl: ctx.body.dataUrl,
        })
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

    router.post(copyAssetToAlbumRoute, async (ctx) => {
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

    router.get(findSimilarAssetsRoute, (ctx) => {
        // 空结果需要区分「相册没索引」与「这张图没向量」，由渲染层给出不同引导。
        const hits = findSimilarAssets(database, {
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            limit: ctx.query.limit ?? 24,
        })
        const items: ReturnType<typeof toAssetSummary>[] = []
        const scores: Record<string, number> = {}
        for (const hit of hits) {
            const row = getAssetRow(database, ctx.params.albumId, hit.seq)
            if (!row) {
                continue
            }
            items.push(toAssetSummary(mediaSecret, row))
            scores[String(hit.seq)] = hit.score
        }
        const reason =
            items.length > 0
                ? ('ok' as const)
                : resolveSimilarReason(database, {
                      albumId: ctx.params.albumId,
                      seq: ctx.params.seq,
                  })
        return { items, scores, reason }
    })

    router.post(batchAssetsRoute, async (ctx) => {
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
            syncAlbumTags(database, ctx.params.albumId)
            return { affected }
        }
        if (ctx.body.action === 'rename') {
            const template = ctx.body.rename
            if (!template) {
                throw new AppError('BAD_REQUEST', '批量重命名需要提供模板')
            }
            const affected = renameAssetsInBatch(ctx.params.albumId, ctx.body.seqs, template)
            // 整批只开一次相册库事务，避免上百条 UPDATE 各等一次写锁。
            syncAlbumAssets(database, ctx.params.albumId, ctx.body.seqs)
            return { affected }
        }
        if (ctx.body.action === 'delete') {
            // 批量删除同样把媒体移入回收站，整批只取一次写入锁；
            // 关联相册在底层按解绑处理，源文件不会被移动或删除。
            const deleted = await deleteAssets({
                database,
                albumId: ctx.params.albumId,
                seqs: ctx.body.seqs,
            })
            // 只广播实际命中的序号：请求里可能夹带已删除或不存在的资产。
            for (const seq of deleted.seqs) {
                emit('asset.deleted', { albumId: ctx.params.albumId, seq })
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
                emit('asset.restored', { albumId: ctx.params.albumId, seq })
            }
            return { affected: restored.restored }
        }
        const placeholders = ctx.body.seqs.map(() => '?').join(', ')
        const aliveRows = database
            .prepare(
                `SELECT seq FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})`,
            )
            .all(ctx.params.albumId, ...ctx.body.seqs) as { seq: number }[]
        const aliveSeqs = aliveRows.map((row) => row.seq)
        if (aliveSeqs.length === 0) {
            return { affected: 0 }
        }
        const alivePlaceholders = aliveSeqs.map(() => '?').join(', ')
        const favorite = ctx.body.action === 'favorite' ? 1 : 0
        const result = database
            .prepare(
                `UPDATE assets SET favorite = ?
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${alivePlaceholders})`,
            )
            .run(favorite, ctx.params.albumId, ...aliveSeqs)
        syncAlbumAssets(database, ctx.params.albumId, aliveSeqs)
        if (ctx.body.action === 'favorite' || ctx.body.action === 'unfavorite') {
            for (const seq of aliveSeqs) {
                emit('asset.field', {
                    albumId: ctx.params.albumId,
                    seq,
                    field: 'favorite',
                    value: ctx.body.action === 'favorite',
                })
            }
        }
        return { affected: Number(result.changes) }
    })

    router.get(getAssetTagsRoute, (ctx) => ({
        items: getAssetTags(database, ctx.params.albumId, ctx.params.seq),
    }))

    router.put(setAssetTagsRoute, (ctx) => {
        const items = applyAssetTags(database, ctx.params.albumId, ctx.params.seq, ctx.body.names)
        syncAlbumTags(database, ctx.params.albumId)
        invalidateTotalCache()
        return { items }
    })
}
