import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AppDatabase } from '../../data/database'
import { mergeAssetTags } from '../../data/tags'
import { toUnixSeconds } from '../../data/util/time'
import type { PixivIllustDetail } from './client'
import { parseJsonStringArray } from './json-array'
import { markPixivWorksLocal } from './store'

/**
 * 单次批量查询最多带的作品数。
 *
 * 远低于 SQLite 的绑定变量上限，避免 IN 列表过长；同步与缺页统计共用同一分块大小。
 */
const CACHE_QUERY_CHUNK = 500

/**
 * `pixiv_marks` 里「本地文件缺失」的标记状态。
 *
 * 记录已在本地、但相册里的媒体文件不在了（被外部删除或数据目录搬迁失败）时写入，
 * 后续在线补全据此判断哪些作品需要重新取图；同步本轮只标记，不触发下载。
 */
export const PIXIV_LOCAL_FILE_MISSING = 'file-missing'

/** 本地作品缓存行。 */
interface CachedIllustRow {
    /** 插画 ID */
    readonly id: string
    /** 标题 */
    readonly title: string | null
    /** 作者昵称 */
    readonly user_name: string | null
    /** 作者 ID */
    readonly user_id: string | null
    /** 页数 */
    readonly page_count: number | null
    /** 方形缩略图地址 */
    readonly thumb_url: string | null
    /** 原文标签 JSON */
    readonly tags_json: string | null
    /** 译名标签 JSON */
    readonly translated_tags_json: string | null
    /** 分页原图地址 JSON */
    readonly page_urls_json: string | null
    /** 是否动图（0/1） */
    readonly is_ugoira: number | null
    /** 抓取状态 */
    readonly status: string | null
}

/**
 * 把本地缓存行转换为可直接使用的作品详情。
 *
 * 作者、标签齐全且状态为 `ok` 时即视为可用；分页原图只有多页作品必需——
 * 单页作品的原图地址来自 `meta_single_page`，早期版本写成 `[]` 的行依然可以
 * 直接用于补链接，不必再回上游。收藏资料库早期写入的行缺作者 ID，仍要补全。
 *
 * @param row 本地作品缓存行
 * @returns 作品详情；缓存不完整时为 null
 */
function toCachedDetail(row: CachedIllustRow): PixivIllustDetail | null {
    if (row.status !== 'ok') {
        return null
    }
    const userId = row.user_id ?? ''
    const userName = row.user_name ?? ''
    const tags = parseJsonStringArray(row.tags_json)
    const urls = parseJsonStringArray(row.page_urls_json)
    const multiPage = (row.page_count ?? 0) > 1
    if (userId.length === 0 || userName.length === 0 || (multiPage && urls.length === 0)) {
        return null
    }
    return {
        id: row.id,
        title: row.title ?? '',
        userName,
        userId,
        // 本地作品表不存头像；补资料时才需要，这里留空避免把作品表当资料表用。
        authorAvatarUrl: null,
        pageCount: row.page_count ?? 0,
        urls,
        thumbUrl: row.thumb_url ?? '',
        tags,
        translatedTags: parseJsonStringArray(row.translated_tags_json),
        isUgoira: row.is_ugoira === 1,
    }
}

/**
 * 按作品 ID 集合一次批量读取本地已完整的作品缓存。
 *
 * 单条 IN 查询完成整批判断，取代逐资产查库；分块只为规避绑定变量上限，
 * 正常批次（默认 100 × 4 超额）只会执行一次 SQL。
 *
 * @param database 应用数据库
 * @param illustIds 本批出现的作品 ID 集合
 * @returns 可直接使用的作品详情映射；缓存不完整的作品不在其中
 * @throws {Error} 数据库查询失败时抛出
 */
export function loadCachedIllustDetails(
    database: AppDatabase,
    illustIds: readonly string[],
): Map<string, PixivIllustDetail> {
    const result = new Map<string, PixivIllustDetail>()
    if (illustIds.length === 0) {
        return result
    }
    for (let start = 0; start < illustIds.length; start += CACHE_QUERY_CHUNK) {
        const chunk = illustIds.slice(start, start + CACHE_QUERY_CHUNK)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = database
            .prepare(
                `SELECT id, title, user_name, user_id, page_count, thumb_url, tags_json,
                    translated_tags_json, page_urls_json, is_ugoira, status
                 FROM pixiv_illusts WHERE id IN (${placeholders})`,
            )
            .all(...chunk) as unknown as CachedIllustRow[]
        for (const row of rows) {
            const detail = toCachedDetail(row)
            if (detail) {
                result.set(row.id, detail)
            }
        }
    }
    return result
}

/**
 * 按作品 ID 集合一次批量读取「本地文件缺失」标记。
 *
 * 与 {@link loadCachedIllustDetails} 同批一次 IN 查询完成，用于区分「记录在且文件在」
 * 与「记录在但文件缺」：有标记的作品仍要进待同步，不能算干净的跳过。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustIds 本批出现的作品 ID 集合
 * @returns 已标记为本地文件缺失的作品 ID 集合
 * @throws {Error} 数据库查询失败时抛出
 */
export function loadPixivLocalFileMarks(
    database: AppDatabase,
    albumId: string,
    illustIds: readonly string[],
): Set<string> {
    const result = new Set<string>()
    for (let start = 0; start < illustIds.length; start += CACHE_QUERY_CHUNK) {
        const chunk = illustIds.slice(start, start + CACHE_QUERY_CHUNK)
        const placeholders = chunk.map(() => '?').join(', ')
        const rows = database
            .prepare(
                `SELECT illust_id FROM pixiv_marks
                 WHERE album_id = ? AND status = ? AND illust_id IN (${placeholders})`,
            )
            .all(albumId, PIXIV_LOCAL_FILE_MISSING, ...chunk) as unknown as { illust_id: string }[]
        for (const row of rows) {
            result.add(row.illust_id)
        }
    }
    return result
}

/**
 * 解析相册的媒体根目录。
 *
 * 关联相册直接以源目录为媒体根；相册包读 `album.json` 声明的 `media` / `storage`
 * 子目录，清单缺失或损坏时按默认 `media` 兜底。只读解析，不修复清单。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 媒体根绝对路径；相册不存在或根路径为空时为 null
 */
export function resolveAlbumMediaRoot(database: AppDatabase, albumId: string): string | null {
    const row = database.prepare('SELECT root_path, kind FROM albums WHERE id = ?').get(albumId) as
        { root_path: string; kind: string | null } | undefined
    if (!row || row.root_path.length === 0) {
        return null
    }
    return resolve(row.root_path)
}

/**
 * 计算媒体文件字节数；不存在、不是普通文件或 0 字节时返回 null。
 *
 * 0 字节文件属于未完整落盘或损坏残留，不能当作「本地有图」。
 *
 * @param mediaRoot 媒体根绝对路径，可为 null
 * @param storageKey 资产在媒体根内的相对路径
 * @returns 文件字节数；不可用时为 null
 */
function assetFileSize(mediaRoot: string | null, storageKey: string): number | null {
    if (mediaRoot === null) {
        return null
    }
    try {
        const stats = statSync(resolve(mediaRoot, storageKey))
        return stats.isFile() && stats.size > 0 ? stats.size : null
    } catch {
        return null
    }
}

/**
 * 判断资产的媒体文件是否仍在本地。
 *
 * 存在且大于 0 字节才算仍在：0 字节残留视为缺失，交给后续在线补全接管，
 * 避免把损坏文件当成已在本地而永久跳过。
 *
 * @param mediaRoot 媒体根绝对路径，可为 null
 * @param storageKey 资产在媒体根内的相对路径
 * @returns 文件存在且非空时返回 true
 */
export function isAssetFilePresent(mediaRoot: string | null, storageKey: string): boolean {
    return assetFileSize(mediaRoot, storageKey) !== null
}

/**
 * 清除作品的「本地文件缺失」标记。
 *
 * 媒体文件补齐之后调用：旧标记若一直留着，同作品的其他分P 会永远无法走干净跳过。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
export function clearPixivLocalFileMark(
    database: AppDatabase,
    albumId: string,
    illustId: string,
): void {
    database
        .prepare('DELETE FROM pixiv_marks WHERE album_id = ? AND illust_id = ? AND status = ?')
        .run(albumId, illustId, PIXIV_LOCAL_FILE_MISSING)
}

/**
 * 标记作品在本地已没有对应媒体文件。
 *
 * 写入 `pixiv_marks`，供后续在线补全读取；本轮同步只标记，不下载、不改链接。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @param checkedAt 检查时间戳
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
export function markPixivLocalFileMissing(
    database: AppDatabase,
    albumId: string,
    illustId: string,
    checkedAt: number,
): void {
    database
        .prepare(
            `INSERT INTO pixiv_marks (album_id, illust_id, status, checked_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (album_id, illust_id) DO UPDATE SET
                 status = excluded.status, checked_at = excluded.checked_at`,
        )
        .run(albumId, illustId, PIXIV_LOCAL_FILE_MISSING, toUnixSeconds(checkedAt))
}

/**
 * 在写入新文件前查找相册里同内容且尚未关联的资产，并直接复用它。
 *
 * 只复用没有 `pixiv_links` 的资产：已有链接的资产可能属于另一件作品，
 * 改写链接会破坏原有关联，因此宁可让本次下载走新建流程。
 *
 * @param options 复用参数
 * @returns 复用资产的序号；没有可复用资产时为 null
 */
export function adoptUnlinkedAssetByHash(options: {
    readonly database: AppDatabase
    readonly albumId: string
    readonly illustId: string
    readonly pageIndex: number
    readonly sha256: string
    readonly tags: readonly string[]
}): number | null {
    const { database, albumId, illustId, pageIndex, sha256, tags } = options
    const row = database
        .prepare(
            `SELECT a.seq AS seq FROM assets AS a
             WHERE a.album_id = ? AND a.sha256 = ? AND a.deleted_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM pixiv_links AS link
                   WHERE link.album_id = a.album_id AND link.asset_seq = a.seq
               )
             LIMIT 1`,
        )
        .get(albumId, sha256) as { seq: number } | undefined
    if (!row) {
        return null
    }
    database
        .prepare(
            `INSERT OR REPLACE INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, ?, ?, ?)`,
        )
        .run(albumId, row.seq, illustId, pageIndex)
    markPixivWorksLocal(database, [illustId], Date.now())
    if (tags.length > 0) {
        mergeAssetTags(database, albumId, row.seq, [...tags])
    }
    return row.seq
}

/** 相册内按文件名命中的本地 Pixiv 资产文件。 */
export interface LocalPixivAssetFile {
    /** 资产序号 */
    readonly seq: number
    /** 完整文件名 */
    readonly filename: string
    /** 相对媒体根的存储键 */
    readonly storageKey: string
    /** 文件名里的页序号，0 起；GIF 为 0 */
    readonly pageIndex: number
    /** 文件字节数，恒大于 0 */
    readonly size: number
}

/**
 * 扫描相册里按 Pixiv 文件名命名、文件仍在的本地图片。
 *
 * 只读本地文件与资产表，不联网、不写库：命中 `{illustId}_p{n}.{ext}` 的页按页序号收集，
 * 命中 `{illustId}.gif` 的动图 GIF 单独返回。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @returns 本地 GIF 与各页文件；没有命中时为空
 */
export function scanLocalPixivAssetFiles(
    database: AppDatabase,
    albumId: string,
    illustId: string,
): { gif: LocalPixivAssetFile | null; pages: Map<number, LocalPixivAssetFile> } {
    const mediaRoot = resolveAlbumMediaRoot(database, albumId)
    const pages = new Map<number, LocalPixivAssetFile>()
    if (mediaRoot === null) {
        return { gif: null, pages }
    }
    const rows = database
        .prepare(
            `SELECT seq, filename, storage_key FROM assets
             WHERE album_id = ? AND deleted_at IS NULL AND (filename = ? OR filename GLOB ?)`,
        )
        .all(albumId, `${illustId}.gif`, `${illustId}_p[0-9]*`) as unknown as {
        seq: number
        filename: string
        storage_key: string
    }[]
    let gif: LocalPixivAssetFile | null = null
    const framePattern = new RegExp(
        `^${illustId.replace(/[^0-9A-Za-z_-]/g, '')}_p(\\d+)\\.[0-9A-Za-z]+$`,
    )
    for (const row of rows) {
        const size = assetFileSize(mediaRoot, row.storage_key)
        if (size === null) {
            continue
        }
        if (row.filename === `${illustId}.gif`) {
            if (gif === null) {
                gif = {
                    seq: row.seq,
                    filename: row.filename,
                    storageKey: row.storage_key,
                    pageIndex: 0,
                    size,
                }
            }
            continue
        }
        const match = framePattern.exec(row.filename)
        if (!match) {
            continue
        }
        const pageIndex = Number(match[1])
        if (!Number.isInteger(pageIndex) || pageIndex < 0 || pages.has(pageIndex)) {
            continue
        }
        pages.set(pageIndex, {
            seq: row.seq,
            filename: row.filename,
            storageKey: row.storage_key,
            pageIndex,
            size,
        })
    }
    return { gif, pages }
}

/**
 * 把本地已有图片登记为作品的页关联，不覆盖已有链接。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @param files 命中的本地文件
 * @returns 新写入的关联数
 */
export function linkLocalPixivAssetFiles(
    database: AppDatabase,
    albumId: string,
    illustId: string,
    files: readonly LocalPixivAssetFile[],
): number {
    if (files.length === 0) {
        return 0
    }
    const insert = database.prepare(
        `INSERT OR IGNORE INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
         VALUES (?, ?, ?, ?)`,
    )
    let linked = 0
    for (const file of files) {
        const result = insert.run(albumId, file.seq, illustId, file.pageIndex)
        if (Number(result.changes) > 0) {
            linked += 1
        }
    }
    return linked
}

/**
 * 读取本地作品缓存可确定的页数，用于判断本地文件是否已完整。
 *
 * 单页与多页作品以 `page_count` 与分页原图地址数的较大值为准；动图在页数不大于 1 时
 * 无法仅凭作品表确认帧是否齐全，必须等动图元数据或本地 GIF。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @returns 可确认的期望页数与是否动图；缓存缺失或无法确认时为 null
 */
export function readLocalWorkPageExpectation(
    database: AppDatabase,
    illustId: string,
): { pageCount: number; isUgoira: boolean } | null {
    const row = database
        .prepare(
            `SELECT page_count, page_urls_json, is_ugoira, status
             FROM pixiv_illusts WHERE id = ?`,
        )
        .get(illustId) as
        | {
              page_count: number | null
              page_urls_json: string | null
              is_ugoira: number | null
              status: string | null
          }
        | undefined
    if (!row || row.status === 'missing') {
        return null
    }
    const isUgoira = row.is_ugoira === 1
    const pageUrls = parseJsonStringArray(row.page_urls_json)
    const pageCount = Math.max(row.page_count ?? 0, pageUrls.length)
    if (pageCount <= 0 || (isUgoira && pageCount <= 1)) {
        return null
    }
    return { pageCount, isUgoira }
}

/**
 * 判断本地已有页文件是否完整覆盖期望的连续页。
 *
 * @param pages 本地已有页序号集合
 * @param expected 期望页数
 * @returns 0 到 expected - 1 全部存在时为 true
 */
export function hasCompleteLocalPages(pages: ReadonlySet<number>, expected: number): boolean {
    if (expected <= 0 || pages.size < expected) {
        return false
    }
    for (let index = 0; index < expected; index += 1) {
        if (!pages.has(index)) {
            return false
        }
    }
    return true
}

/**
 * 判断作品在相册里的本地文件是否已经完整覆盖期望页数。
 *
 * 有完整 GIF 视为完整；否则按作品缓存可确认的期望页数检查连续页。
 * 仅依赖本地文件与作品表，不联网。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param illustId 作品 ID
 * @returns 全部期望页都在盘上时为 true
 */
export function hasCompleteLocalPixivFiles(
    database: AppDatabase,
    albumId: string,
    illustId: string,
): boolean {
    const scanned = scanLocalPixivAssetFiles(database, albumId, illustId)
    if (scanned.gif !== null) {
        return true
    }
    const expectation = readLocalWorkPageExpectation(database, illustId)
    if (expectation === null) {
        return false
    }
    return hasCompleteLocalPages(new Set(scanned.pages.keys()), expectation.pageCount)
}
