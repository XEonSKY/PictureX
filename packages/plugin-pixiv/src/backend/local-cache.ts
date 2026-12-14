import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AppDatabase } from '@picturex/core/db'
import { mergeAssetTags } from '@picturex/core/tags'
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
    if (
        userId.length === 0 ||
        userName.length === 0 ||
        tags.length === 0 ||
        (multiPage && urls.length === 0)
    ) {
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
 * 判断资产的媒体文件是否仍在本地。
 *
 * 只做存在性检查，不读取内容；相册根未知或路径异常时按缺失处理，
 * 让后续在线补全有机会接管，而不是把资产当成已在本地。
 *
 * @param mediaRoot 媒体根绝对路径，可为 null
 * @param storageKey 资产在媒体根内的相对路径
 * @returns 文件存在时返回 true
 */
export function isAssetFilePresent(mediaRoot: string | null, storageKey: string): boolean {
    if (mediaRoot === null) {
        return false
    }
    try {
        return existsSync(resolve(mediaRoot, storageKey))
    } catch {
        return false
    }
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
        .run(albumId, illustId, PIXIV_LOCAL_FILE_MISSING, checkedAt)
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
