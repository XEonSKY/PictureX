import { statSync } from 'node:fs'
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
} from '../../renderer/contracts'
import { signFileUrl } from '../../renderer/contracts/signing'
import { buildMediaUrl, getAssetRow, isHeicFilename, toAssetSummary } from '../asset-rows'
import { type AssetRow } from '../asset-rows'
import { unbindAsset } from '../data/album/linked'
import { resolveInsideRoot } from '../data/util'
import { fromUnixSeconds } from '../data/util/time'
import { queryInChunks } from '../data/util/in-chunks'
import { type AppDatabase } from '../data/database'
import { assertValidAssetFilename } from '../kernel-helpers'
import {
    readThumbForProtocol,
    resolveThumbForProtocol,
    type ProtocolThumbResult,
} from '../data/media/thumbs/read'
import { putThumb, type ThumbSize } from '../data/media/thumbs/cache'
import { renderThumbShared, renderThumbnailOffthread } from '../data/media/thumbs/warm'
import { deleteAssets, purgeAlbumTrash, restoreAssets } from '../data/media/trash'
import { copyAssetToAlbum, rewriteAsset } from '../data/media/asset-write'
import { getOrCreateMachineId } from '../data/id'
import { resolveFfmpegPath } from '../data/media'
import {
    getVideoSprite,
    VideoTranscodeQueue,
    probeVideoFile,
    resolvePlaybackMode,
    transcodeAudioArgs,
    transcodeCachePath,
    transcodeContainerArgs,
    transcodeFingerprint,
} from '../data/media/video'
import { type VideoEncoderChoice, type VideoProbe } from '../data/media/video'
import { renderVideoFrame } from '../data/media/video/frame'
import { applyAssetTags, getAssetTags } from '../data/tags'
import { syncAlbumAsset, syncAlbumAssets, syncAlbumTags } from '../data/album'
import { type Router } from '../../renderer/contracts'

/**
 * 资产查询、媒体读取、编辑、标签与相似检索路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface AssetRouteDeps {
    database: AppDatabase
    mediaSecret: string
    options: { dataDir: string }
    /**
     * 核心写操作对渲染层的显式回调；取代原全局事件总线。
     *
     * 载荷只传相册 ID 与资产序号，不再传数据库句柄。
     */
    libraryEvents: {
        assetWritten: (albumId: string, seq: number) => void
        assetDeleted: (albumId: string, seq: number) => void
        assetRestored: (albumId: string, seq: number) => void
        assetField: (albumId: string, seq: number) => void
        assetPurged: (albumId: string, seqs: readonly number[]) => void
    }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    mediaCacheRoot: string
    videoProbeCache: Map<string, VideoProbe>
    chromiumPlayableContainers: Set<string>
    /** 惰性读取当前生效的视频编码器：检测在主进程启动后异步完成 */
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
    /** 在只读查询 worker 执行重查询；支持取消信号 */
    readQuery: (sql: string, args: (string | number)[], signal?: AbortSignal) => Promise<unknown[]>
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
        libraryEvents,
        mediaCacheRoot,
        videoProbeCache,
        chromiumPlayableContainers,
        getVideoEncoder,
        videoTranscodeQueue,
        resolveAssetFile,
        readCachedTotal,
        rememberCachedTotal,
        readQuery,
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

    router.on(listAssetsRoute, async (ctx) => {
        if (ctx.signal.aborted) {
            throw new AppError('UNAVAILABLE', '请求已取消')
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
            // 3 个字符及以上走 FTS5 trigram 子串索引；更短的词 trigram 无法建词元，回退 LIKE。
            const term = ctx.query.search
            if (term.length >= 3) {
                const match = `"${term.replaceAll('"', '""')}"`
                filters.push(
                    `(assets.rowid IN (SELECT rowid FROM asset_filename_fts WHERE asset_filename_fts MATCH ?)
                      OR EXISTS (SELECT 1 FROM asset_tag_search
                                 WHERE asset_tag_search.album_id = assets.album_id
                                   AND asset_tag_search.asset_seq = assets.seq
                                   AND asset_tag_search MATCH ?))`,
                )
                params.push(match, match)
            } else {
                const pattern = `%${escapeLike(term)}%`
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
        }
        const where = filters.join(' AND ')
        const baseColumns = `global_id, album_id, seq, filename, kind, width, height, size,
            taken_at, added_at, favorite, ${sortColumn} AS sort_value`
        // 窗口函数在 WHERE 之后求值：首屏（无游标、无偏移）才顺带算全量总数。
        // 偏移跳转只看当前页；窗口函数会强制扫完整张有序结果，让 8 万级相册每次跳转
        // 多花上百毫秒，因此偏移查询改用单独的轻量 COUNT。
        const withWindowTotal = cursor === null && offset === undefined
        const columns = withWindowTotal
            ? `${baseColumns}, COUNT(*) OVER() AS total_count`
            : baseColumns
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
        const rows = (await readQuery(sql, args, ctx.signal)) as unknown as (AssetRow & {
            total_count?: number
        })[]
        // 总数由窗口函数在列表查询时顺带算出（同一 where、不含游标条件），不再单独 COUNT 扫描；
        // 空页（如游标已越过末尾）没有行可读时回落到短 TTL 缓存/一次 COUNT。
        const totalKey = `${where}:${JSON.stringify(params)}`
        const windowTotal = rows[0]?.total_count
        let total: number
        if (windowTotal !== undefined) {
            rememberCachedTotal(totalKey, windowTotal)
            total = windowTotal
        } else if (offset !== undefined) {
            const countRows = (await readQuery(
                `SELECT COUNT(*) AS c FROM assets WHERE ${where}`,
                params,
                ctx.signal,
            )) as unknown as { c: number }[]
            total = countRows[0]?.c ?? 0
            rememberCachedTotal(totalKey, total)
        } else {
            total = readCachedTotal(totalKey, () => {
                const row = database
                    .prepare(`SELECT COUNT(*) AS c FROM assets WHERE ${where}`)
                    .get(...params) as { c: number } | undefined
                return row?.c ?? 0
            })
        }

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

    router.on(listLibraryAssetsRoute, async (ctx) => {
        if (ctx.signal.aborted) {
            throw new AppError('UNAVAILABLE', '请求已取消')
        }
        // 关联相册清理可能扫描数万条文件：放到后台分块执行，不让图库首屏等它。
        void sweepLinkedAlbumsThrottled()
        const limit = ctx.query.limit
        // 游标只在本次会话内产生，格式不合法说明调用方有 bug；直接拒绝而不是静默从头翻页。
        const cursor = ctx.query.cursor ? decodeLibraryCursor(ctx.query.cursor) : null
        if (ctx.query.cursor && cursor === null) {
            throw new AppError('BAD_REQUEST', '图库游标格式不合法')
        }
        const filters = [
            'deleted_at IS NULL',
            // 全局图库必须过滤孤儿资产：删相册时若有在途任务写入，会留下 album_id 指向不存在相册的行（ENG-04）。
            'EXISTS (SELECT 1 FROM albums a WHERE a.id = assets.album_id)',
        ]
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
            const term = ctx.query.search
            if (term.length >= 3) {
                const match = `"${term.replaceAll('"', '""')}"`
                filters.push(
                    `(assets.rowid IN (SELECT rowid FROM asset_filename_fts WHERE asset_filename_fts MATCH ?)
                      OR EXISTS (SELECT 1 FROM asset_tag_search
                                 WHERE asset_tag_search.album_id = assets.album_id
                                   AND asset_tag_search.asset_seq = assets.seq
                                   AND asset_tag_search MATCH ?))`,
                )
                params.push(match, match)
            } else {
                const pattern = `%${escapeLike(term)}%`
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
        }
        if (ctx.query.pixiv === 'true') {
            // Pixiv 文件名形如 137908205_p0.jpg：SQLite 没有正则，这里用 GLOB 粗筛，
            // 渲染层再用提取器精确判定，宁可多筛几张也不要漏。
            filters.push("filename GLOB '*[0-9]_p[0-9]*'")
        }
        const where = filters.join(' AND ')
        const sortExpression = 'COALESCE(taken_at, added_at)'
        const baseColumns = `global_id, album_id, seq, filename, kind, width, height, size,
            taken_at, added_at, deleted_at, favorite, ${sortExpression} AS sort_value`
        const columns = cursor ? baseColumns : `${baseColumns}, COUNT(*) OVER() AS total_count`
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
        const rows = (await readQuery(sql, args, ctx.signal)) as unknown as (AssetRow & {
            total_count?: number
        })[]
        // 全局库与相册列表一致：总数只受过滤条件约束，与游标分页无关；由窗口函数顺带算出。
        const totalKey = `${where}:${JSON.stringify(params)}`
        const windowTotal = rows[0]?.total_count
        if (windowTotal !== undefined) {
            rememberCachedTotal(totalKey, windowTotal)
        }
        const total =
            windowTotal ??
            readCachedTotal(totalKey, () => {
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

    router.on(favoriteAssetRoute, (ctx) => {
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
        libraryEvents.assetField(ctx.params.albumId, ctx.params.seq)
        return toAssetSummary(mediaSecret, row)
    })

    router.on(deleteAssetRoute, async (ctx) => {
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
            libraryEvents.assetDeleted(ctx.params.albumId, ctx.params.seq)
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
        libraryEvents.assetDeleted(ctx.params.albumId, ctx.params.seq)
        return { albumId: ctx.params.albumId, seq: ctx.params.seq }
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
        const row = database
            .prepare(
                `SELECT assets.global_id AS global_id, assets.album_id AS album_id,
                    assets.seq AS seq, assets.filename AS filename, assets.ext AS ext,
                    assets.mime AS mime, assets.kind AS kind, assets.size AS size,
                    assets.width AS width, assets.height AS height, assets.sha256 AS sha256,
                    assets.phash AS phash, assets.taken_at AS taken_at,
                    assets.added_at AS added_at, assets.meta_json AS meta_json,
                    assets.storage_key AS storage_key, assets.seq_hex AS seq_hex,
                    albums.root_path AS root_path,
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
                  seq_hex: string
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
                    row.seq_hex,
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
            takenAt: row.taken_at === null ? null : fromUnixSeconds(row.taken_at),
            addedAt: fromUnixSeconds(row.added_at),
            meta,
            // 原图走签名媒体的 original 变体，查看器据此显示真实原图而不是缩略图。
            originalUrl: buildMediaUrl(mediaSecret, row.album_id, row.seq, 'original'),
            // 缩略图签名地址：渲染层图片加载失败（多为签名过期）时重取重试。
            thumbUrl: buildMediaUrl(mediaSecret, row.album_id, row.seq, 'thumb'),
            // Chromium 无法解码 HEIC/HEIF，这类资产额外提供 JPEG 预览地址。
            previewUrl: isHeicFilename(row.filename)
                ? buildMediaUrl(mediaSecret, row.album_id, row.seq, 'preview')
                : null,
            colorSpace,
        }
    })

    router.on(getAssetFrameRoute, async (ctx) => {
        const row = database
            .prepare(
                `SELECT assets.kind AS kind, assets.sha256 AS sha256,
                    assets.duration_ms AS duration_ms, assets.storage_key AS storage_key,
                    assets.seq_hex AS seq_hex,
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
                  seq_hex: string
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
        const { path: filePath } = resolveAssetFile(
            row.root_path,
            row.album_kind,
            row.storage_key,
            row.seq_hex,
        )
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

    router.on(getAssetMediaRoute, async (ctx) => {
        const row = database
            .prepare(
                `SELECT assets.storage_key AS storage_key, assets.seq_hex AS seq_hex,
                    assets.mime AS mime,
                    albums.root_path AS root_path, albums.kind AS kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ?`,
            )
            .get(ctx.params.albumId, ctx.params.seq) as
            | {
                  storage_key: string
                  seq_hex: string
                  mime: string
                  root_path: string
                  kind: string
              }
            | undefined
        if (!row || row.root_path.length === 0) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        const { base, path: filePath } = resolveAssetFile(
            row.root_path,
            row.kind,
            row.storage_key,
            row.seq_hex,
        )
        // 再做一次真实路径校验：相册目录内的符号链接不能把读取引到媒体根之外。
        const realPath = await resolveInsideRoot(base, filePath)
        if (!realPath) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        return { root: base, path: realPath, mime: row.mime || 'application/octet-stream' }
    })

    /** 视频资产路由共用的文件定位与探测信息。 */
    interface VideoAssetContext {
        /** 资产数据库行 */
        readonly row: {
            kind: string
            sha256: string | null
            duration_ms: number | null
            storage_key: string
            seq_hex: string
            root_path: string
            album_kind: string
        }
        /** 源文件绝对路径 */
        readonly filePath: string
        /** 文件状态，用于探测缓存键与回退哈希 */
        readonly fileStat: { readonly size: number; readonly mtimeMs: number }
        /** 探测缓存键 */
        readonly probeKey: string
    }

    /**
     * 读取视频资产并校验文件存在。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @returns 视频上下文
     */
    function loadVideoContext(albumId: string, seq: number): VideoAssetContext {
        const row = database
            .prepare(
                `SELECT assets.kind AS kind, assets.sha256 AS sha256, assets.duration_ms AS duration_ms,
                    assets.storage_key AS storage_key, assets.seq_hex AS seq_hex,
                    albums.root_path AS root_path,
                    albums.kind AS album_kind
                 FROM assets JOIN albums ON albums.id = assets.album_id
                 WHERE assets.album_id = ? AND assets.seq = ?`,
            )
            .get(albumId, seq) as VideoAssetContext['row'] | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '资产不存在')
        }
        if (row.kind !== 'video') {
            throw new AppError('BAD_REQUEST', '该资产不是视频')
        }
        if (row.root_path.length === 0) {
            throw new AppError('NOT_FOUND', '媒体文件不存在')
        }
        const { path: filePath } = resolveAssetFile(
            row.root_path,
            row.album_kind,
            row.storage_key,
            row.seq_hex,
        )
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

    /**
     * 读取（或探测后缓存）视频的编码信息。
     *
     * @param context 视频上下文
     * @returns 探测结果；探测不可用时为 null
     */
    async function resolveVideoProbe(context: VideoAssetContext): Promise<VideoProbe | null> {
        let probe = videoProbeCache.get(context.probeKey)
        if (!probe) {
            const detected = await probeVideoFile(context.filePath, resolveFfmpegPath()).catch(
                (): VideoProbe | null => null,
            )
            if (detected) {
                // 只保留最近 32 条，文件被替换后键自然失效。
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

    /**
     * 计算转码缓存键与目标路径，GET / DELETE 两条路由共用同一口径。
     *
     * @param context 视频上下文
     * @param probe 探测结果
     * @returns 缓存键、目标路径与时长
     */
    function resolveTranscodeTarget(
        context: VideoAssetContext,
        probe: VideoProbe,
    ): { cacheKey: string; outputPath: string; durationMs: number; hasAudio: boolean } {
        const durationMs = probe.durationMs > 0 ? probe.durationMs : (context.row.duration_ms ?? 0)
        // 缓存键：源内容哈希 + 转码参数指纹（含编码器名），换编码器后旧结果自然失效。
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
            outputPath: transcodeCachePath(mediaCacheRoot, sourceHash, fingerprint),
            durationMs,
            hasAudio: probe.audioCodec !== null,
        }
    }

    router.on(getAssetVideoRoute, async (ctx) => {
        const context = loadVideoContext(ctx.params.albumId, ctx.params.seq)
        const { row, filePath } = context
        const probe = await resolveVideoProbe(context)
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
            // 用户正在打开的视频优先转码；后台预取应使用 low/normal。
            priority: 'high',
        })
        if (state.status === 'failed' || state.status === 'cancelled') {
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
            url: signFileUrl(mediaSecret, sprite.path, 6 * 60 * 60_000),
            frameWidth: sprite.frameWidth,
            frameHeight: sprite.frameHeight,
            columns: sprite.columns,
            rows: sprite.rows,
            frameCount: sprite.frameCount,
            intervalMs: sprite.intervalMs,
            durationMs: sprite.durationMs,
        }
    })

    /** 按需缩略图并发生成上限：整屏缺图时最多同时解码 2 路，避免 64 路请求同时压爆解码栈（ENG-15）。 */
    const MAX_CONCURRENT_THUMB_GEN = 6
    let activeThumbGen = 0
    const thumbGenWaiters: Array<() => void> = []

    /**
     * 用信号量包住按需缩略图生成，限制并发解码数；槽位在完成时直接移交给下一个等待者。
     *
     * @param task 生成任务
     * @returns 任务结果
     */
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
                // 直接把槽位移交给等待者（计数不变），避免短暂超限。
                next()
            } else {
                activeThumbGen -= 1
            }
        }
    }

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
    /** 小档位按需生成的合并表：网格占位与查看器同时请求同一张图时只解码一次。 */
    const smallThumbInflight = new Map<string, Promise<ProtocolThumbResult | null>>()
    async function generateSmallThumb(albumId: string, seq: number, sizeParam: ThumbSize) {
        if (sizeParam !== 64 && sizeParam !== 256) {
            return null
        }
        const size = sizeParam
        const inflightKey = `${albumId}:${String(seq)}:${size}`
        const existing = smallThumbInflight.get(inflightKey)
        if (existing) {
            return existing
        }
        const task = (async (): Promise<ProtocolThumbResult | null> => {
            const row = database
                .prepare(
                    `SELECT assets.storage_key AS storage_key, assets.seq_hex AS seq_hex,
                            assets.kind AS kind,
                            assets.sha256 AS sha256, assets.size AS size,
                            albums.root_path AS root_path, albums.kind AS album_kind
                     FROM assets JOIN albums ON albums.id = assets.album_id
                     WHERE assets.album_id = ? AND assets.seq = ? AND assets.deleted_at IS NULL`,
                )
                .get(albumId, seq) as
                | {
                      storage_key: string
                      seq_hex: string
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
            return withThumbGenSlot(async () => {
                try {
                    const file = resolveAssetFile(
                        row.root_path,
                        row.album_kind,
                        row.storage_key,
                        row.seq_hex,
                    )
                    const { data } = await renderThumbShared(albumId, seq, size, async () => ({
                        data: await renderThumbnailOffthread(file.path, size),
                        // 指纹只表达内容版本：没有 sha256 时用「存储键 + 大小」。
                        fingerprint: row.sha256 ?? `${row.storage_key}:${String(row.size)}`,
                    }))
                    await putThumb({
                        database,
                        cacheRoot,
                        albumId,
                        assetSeq: seq,
                        size,
                        data,
                        fingerprint: row.sha256 ?? `${row.storage_key}:${String(row.size)}`,
                    })
                    return await readThumbForProtocol(database, cacheRoot, albumId, seq, size)
                } catch {
                    return null
                }
            })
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
        let result = await readThumbForProtocol(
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

    router.on(renameAssetRoute, (ctx) => {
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
        // 重命名影响按名称搜索与总数缓存，同时通知其它视图刷新字段。
        invalidateTotalCache()
        libraryEvents.assetField(ctx.params.albumId, ctx.params.seq)
        return toAssetSummary(mediaSecret, row)
    })

    router.on(rewriteAssetRoute, async (ctx) => {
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
        // 复制入库是新资产落进目标相册：广播图库变更，让对应视图即时出现这张图。
        libraryEvents.assetWritten(targetAlbumId, copied.seq)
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
            syncAlbumTags(database, ctx.params.albumId, {
                seqs: ctx.body.seqs,
                tagIds: ctx.body.tagIds ?? [],
            })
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
        // 固定分块执行：外部输入的 seqs 可能超过变量上限，且形态固定的 SQL 才能稳定命中语句缓存。
        const aliveSeqs = queryInChunks(ctx.body.seqs, (placeholders, batch) =>
            (
                database
                    .prepare(
                        `SELECT seq FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})`,
                    )
                    .all(ctx.params.albumId, ...batch) as { seq: number }[]
            ).map((row) => row.seq),
        ).flat()
        if (aliveSeqs.length === 0) {
            return { affected: 0 }
        }
        const result = queryInChunks<number>(aliveSeqs, (placeholders, batch) => {
            const update = database
                .prepare(
                    `UPDATE assets SET favorite = ?
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})`,
                )
                .run(favorite, ctx.params.albumId, ...batch)
            return Number(update.changes)
        }).reduce((sum, changes) => sum + changes, 0)
        syncAlbumAssets(database, ctx.params.albumId, aliveSeqs)
        if (ctx.body.action === 'favorite' || ctx.body.action === 'unfavorite') {
            for (const seq of aliveSeqs) {
                libraryEvents.assetField(ctx.params.albumId, seq)
            }
        }
        return { affected: result }
    })

    router.on(getAssetTagsRoute, (ctx) => ({
        items: getAssetTags(database, ctx.params.albumId, ctx.params.seq),
    }))

    router.on(setAssetTagsRoute, (ctx) => {
        const items = applyAssetTags(database, ctx.params.albumId, ctx.params.seq, ctx.body.names)
        syncAlbumTags(database, ctx.params.albumId, { seqs: [ctx.params.seq] })
        invalidateTotalCache()
        return { items }
    })
}
