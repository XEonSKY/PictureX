import { existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError, parsePixivFilename, type AlbumInfoStats } from '../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { thumbLargeSize, thumbMediumSize } from '../../renderer/contracts/thumbnail-sizes'
import { openAlbumStore } from '../data/album/album-store'
import { isLooseAlbum } from '../data/album/loose'
import { getAlbumRecord, listAlbumRecords } from '../data/album/registry'
import { openThumbsCacheDatabase } from '../data/database/thumbs'
import { isAnalysisComplete } from '../data/media/analysis-criteria'

/** 查询 pixiv.db 时单条 SQL 的最大绑定参数数量。 */
const PIXIV_ID_CHUNK = 400

/** 统计结果的短时缓存时长（毫秒）：汇总卡片与并发请求不重复扫整册文件。 */
const statsTtlMs = 5_000

/** 缓存条目。 */
interface StatsCacheEntry {
    readonly at: number
    readonly value: AlbumInfoStats
}

/** 每个应用数据库各自的统计缓存：按相册 ID 索引，避免切换数据目录后串用。 */
const caches = new WeakMap<AppDatabase, Map<number, StatsCacheEntry>>()

/** 单个相册库的活动资产行。 */
interface AlbumAssetRow {
    readonly file_id: number
    readonly kind: string
    readonly storage_key: string
    readonly phash: string | null
    readonly meta_json: string
}

/**
 * 读取单个相册库的活动资产行（含分析结果所需的最小列集）。
 *
 * @param store 相册库
 * @param albumId 相册 ID
 * @returns 活动资产行
 */
function readActiveAssetRows(
    store: ReturnType<typeof openAlbumStore>,
    albumId: number,
): AlbumAssetRow[] {
    return store
        .prepare(
            `SELECT f.file_id AS file_id, f.kind AS kind, f.storage_key AS storage_key,
                    e.phash AS phash, COALESCE(e.meta_json, '{}') AS meta_json
             FROM album_files f
             LEFT JOIN album_file_exts e
               ON e.album_id = f.album_id AND e.file_id = f.file_id
             WHERE f.album_id = ? AND f.deleted_at IS NULL`,
        )
        .all(albumId) as unknown as AlbumAssetRow[]
}

/**
 * 读取中图与大图两档缩略图都已就绪的资产序号。
 *
 * @param albumId 相册 ID
 * @param cacheRoot 缩略图缓存根
 * @returns 已就绪的资产序号集合
 */
function readReadySeqs(albumId: number, cacheRoot: string): Set<number> {
    const rows = openThumbsCacheDatabase(cacheRoot)
        .prepare(
            `SELECT asset_seq FROM thumbs
             WHERE album_id = ? AND state = 'ready' AND size IN (${String(thumbMediumSize)}, ${String(thumbLargeSize)})
             GROUP BY asset_seq HAVING COUNT(DISTINCT size) = 2`,
        )
        .all(albumId) as { asset_seq: number }[]
    return new Set(rows.map((row) => Number(row.asset_seq)))
}

/**
 * 查询本地 Pixiv 资料库里已经存在的作品 ID。
 *
 * @param pixivDb pixiv.db 只读连接；文件不存在或打开失败时为 null
 * @param illustIds 候选作品 ID
 * @returns 已有资料的作品 ID 集合
 */
function readKnownIllustIds(
    pixivDb: DatabaseSync | null,
    illustIds: ReadonlySet<string>,
): Set<string> {
    const known = new Set<string>()
    if (pixivDb === null || illustIds.size === 0) {
        return known
    }
    const ids = [...illustIds]
    try {
        for (let start = 0; start < ids.length; start += PIXIV_ID_CHUNK) {
            const chunk = ids.slice(start, start + PIXIV_ID_CHUNK)
            const placeholders = chunk.map(() => '?').join(', ')
            const rows = pixivDb
                .prepare(
                    `SELECT illust_id FROM main.pixiv_illusts WHERE illust_id IN (${placeholders})`,
                )
                .all(...chunk) as { illust_id: string }[]
            for (const row of rows) {
                known.add(String(row.illust_id))
            }
        }
    } catch {
        // pixiv.db 损坏或结构不符时只按「没有本地数据」统计，不影响相册页打开。
    }
    return known
}

/**
 * 打开本地 Pixiv 资料库的只读连接；文件不存在时返回 null。
 *
 * @param database 应用数据库
 * @returns 只读连接或 null
 */
function openPixivReadOnly(database: AppDatabase): DatabaseSync | null {
    const path = join(dirname(database.path), 'pixiv.db')
    if (!existsSync(path)) {
        return null
    }
    try {
        return new DatabaseSync(path, { readOnly: true })
    } catch {
        return null
    }
}

/**
 * 读取相册信息卡片所需的统计。
 *
 * 「已完成分析」与待分析判定共用同一准则：图片以持久化 pHash 为准，视频要求 540/1200
 * 两档缩略图齐全；「本地 Pixiv 数据」按共享文件名规则解析作品号，资料库存在该作品即算完成。
 * 宽高与 pHash 从相册库读取，Pixiv 作品表来自数据根下的全局 pixiv.db。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param cacheRoot 缩略图缓存根（`<dataDir>/cache` 或数据根）
 * @returns 分析进度与本地 Pixiv 数据覆盖
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export function readAlbumInfoStats(
    database: AppDatabase,
    albumId: number,
    cacheRoot: string,
): AlbumInfoStats {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    let cache = caches.get(database)
    if (cache === undefined) {
        cache = new Map()
        caches.set(database, cache)
    }
    const cached = cache.get(albumId)
    const now = Date.now()
    if (cached && now - cached.at < statsTtlMs) {
        return cached.value
    }
    const scopeIds = isLooseAlbum(record.type, record.path)
        ? listAlbumRecords(database).map((album) => album.album_id)
        : [albumId]
    const pixivDb = openPixivReadOnly(database)
    let analyzedDone = 0
    let total = 0
    let pixivDone = 0
    /** 本相册中解析出的 Pixiv 作品号 → 命中该作品号的资产数。 */
    const matchedIllusts = new Map<string, number>()
    try {
        for (const id of scopeIds) {
            let store: ReturnType<typeof openAlbumStore>
            try {
                const scopeRecord = getAlbumRecord(database, id)
                if (scopeRecord?.type === 'normal' && !existsSync(scopeRecord.path)) {
                    continue
                }
                store = openAlbumStore(database, id)
            } catch {
                continue
            }
            let rows: AlbumAssetRow[]
            let ready: Set<number>
            try {
                rows = readActiveAssetRows(store, id)
                ready = readReadySeqs(id, cacheRoot)
            } catch {
                continue
            }
            total += rows.length
            for (const row of rows) {
                const fileId = Number(row.file_id)
                if (
                    isAnalysisComplete({
                        kind: row.kind,
                        phash: row.phash,
                        hasBothThumbnails: ready.has(fileId),
                        hasFileInfo:
                            typeof row.meta_json === 'string' &&
                            row.meta_json.trim() !== '' &&
                            row.meta_json.trim() !== '{}',
                    })
                ) {
                    analyzedDone += 1
                }
                const parsed = parsePixivFilename(
                    basename(String(row.storage_key).replaceAll('\\', '/')),
                )
                if (parsed) {
                    matchedIllusts.set(
                        parsed.illustId,
                        (matchedIllusts.get(parsed.illustId) ?? 0) + 1,
                    )
                }
            }
        }
        const known = readKnownIllustIds(pixivDb, new Set(matchedIllusts.keys()))
        for (const [illustId, count] of matchedIllusts) {
            if (known.has(illustId)) {
                pixivDone += count
            }
        }
    } finally {
        pixivDb?.close()
    }
    const value: AlbumInfoStats = {
        analyzed: { done: analyzedDone, total },
        localPixiv: { done: pixivDone, total },
    }
    cache.set(albumId, { at: now, value })
    return value
}
