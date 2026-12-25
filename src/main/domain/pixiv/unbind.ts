import type { AppDatabase } from '../../data/database'
import type { PixivImageCache } from './image-cache'
import { pixivImageCacheKey } from './image-cache'
import { parseJsonStringArray } from './json-array'
import { profileImageDir, removeProfileImages } from './profile-pack'

/** 解绑清理结果。 */
export interface UnlinkedAlbumCleanupResult {
    /** 清掉的关联行数 */
    readonly links: number
    /** 清掉的图片缓存条目数 */
    readonly cacheEntries: number
    /** 被清空本地封面键的作者数 */
    readonly authors: number
    /** 被清空本地封面键的标签数 */
    readonly tags: number
}

/** 单批 SQL 参数上限，与作品统计批大小同一量级。 */
const batchSize = 200

/**
 * 把数组切成固定大小的批。
 *
 * @param values 全部值
 * @returns 分批后的数组
 */
function chunk<T>(values: readonly T[]): T[][] {
    const result: T[][] = []
    for (let start = 0; start < values.length; start += batchSize) {
        result.push(values.slice(start, start + batchSize))
    }
    return result
}

/**
 * 相册解绑/删除后清理 Pixiv 关联与不再被引用的本地缓存。
 *
 * 只删该相册自己登记的 pixiv_links，然后判断哪些作品已不再被任何相册引用；
 * 这些孤儿作品的缩略图/封面缓存若没有被其它相册仍在使用，就从缓存里移除，
 * 同时清空对应作者/标签的本地封面键，让查询层回退远程地址。
 *
 * @param options 数据库、数据目录与图片缓存
 * @returns 清理统计
 */
export async function cleanupUnlinkedAlbum(options: {
    readonly database: AppDatabase
    readonly cache: PixivImageCache
    readonly albumId: string
}): Promise<UnlinkedAlbumCleanupResult> {
    const { database, cache, albumId } = options
    const affected = database
        .prepare('SELECT DISTINCT illust_id FROM pixiv_links WHERE album_id = ?')
        .all(albumId) as unknown as { illust_id: string }[]
    const links = database
        .prepare('DELETE FROM pixiv_links WHERE album_id = ?')
        .run(albumId).changes
    if (affected.length === 0) {
        return { links: Number(links), cacheEntries: 0, authors: 0, tags: 0 }
    }
    const affectedIds = affected.map((row) => row.illust_id)
    // 删除后再判断：仍被别的相册引用的作品不能算孤儿。
    const stillLinked = new Set<string>()
    for (const batch of chunk(affectedIds)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = database
            .prepare(
                `SELECT DISTINCT illust_id FROM pixiv_links
                 WHERE illust_id IN (${placeholders})`,
            )
            .all(...batch) as unknown as { illust_id: string }[]
        for (const row of rows) {
            stillLinked.add(row.illust_id)
        }
    }
    const orphanIds = affectedIds.filter((id) => !stillLinked.has(id))
    if (orphanIds.length === 0) {
        return { links: Number(links), cacheEntries: 0, authors: 0, tags: 0 }
    }
    const candidates = new Set<string>()
    for (const batch of chunk(orphanIds)) {
        const placeholders = batch.map(() => '?').join(', ')
        const rows = database
            .prepare(
                `SELECT thumb_url AS thumb_url, page_urls_json AS page_urls_json
                 FROM pixiv_illusts WHERE id IN (${placeholders})`,
            )
            .all(...batch) as unknown as {
            thumb_url: string | null
            page_urls_json: string | null
        }[]
        for (const row of rows) {
            if (row.thumb_url !== null && row.thumb_url.length > 0) {
                candidates.add(row.thumb_url)
            }
            for (const url of parseJsonStringArray(row.page_urls_json)) {
                if (url.length > 0) {
                    candidates.add(url)
                }
            }
        }
    }
    const removable: string[] = []
    for (const url of candidates) {
        // 另一张仍被引用的作品使用同一地址时保留：缓存按 URL 共享，不能按相册误删。
        const stillUsed = database
            .prepare(
                `SELECT 1 AS ok FROM pixiv_illusts AS w
                 WHERE w.thumb_url = ?
                   AND EXISTS (SELECT 1 FROM pixiv_links AS link WHERE link.illust_id = w.id)
                 LIMIT 1`,
            )
            .get(url)
        if (stillUsed) {
            continue
        }
        const usedAsPage = database
            .prepare(
                `SELECT 1 AS ok FROM pixiv_illusts AS w
                 WHERE instr(w.page_urls_json, ?) > 0
                   AND EXISTS (SELECT 1 FROM pixiv_links AS link WHERE link.illust_id = w.id)
                 LIMIT 1`,
            )
            .get(url)
        if (usedAsPage) {
            continue
        }
        const usedAsAvatar = database
            .prepare('SELECT 1 AS ok FROM pixiv_authors WHERE avatar_url = ? LIMIT 1')
            .get(url)
        if (usedAsAvatar) {
            continue
        }
        removable.push(url)
    }
    let cacheEntries = 0
    const removedKeys = new Set<string>()
    // 封面统一在 pack 里，一次重写删完整批；逐条 remove 会让 pack 重写 N 次。
    const coverKeys = removable.map((url) => pixivImageCacheKey(url))
    if (coverKeys.length > 0) {
        cacheEntries += await removeProfileImages(
            profileImageDir(cache.dataDir),
            'cover',
            coverKeys,
        )
        for (const batch of chunk(coverKeys)) {
            const placeholders = batch.map(() => '?').join(', ')
            cacheEntries += Number(
                database
                    .prepare(
                        `DELETE FROM pixiv_image_cache
                         WHERE partition = 'cover' AND cache_key IN (${placeholders})`,
                    )
                    .run(...batch).changes,
            )
        }
    }
    for (const url of removable) {
        try {
            if ((await cache.remove('thumb', url)) > 0) {
                cacheEntries += 1
            }
            removedKeys.add(pixivImageCacheKey(url))
        } catch {
            // 缓存条目已被淘汰或地址非法时跳过，不影响关联清理。
        }
    }
    // 作者/标签的本地封面键来自这些作品缩略图时一并清空；远程地址保留，
    // 查询层会立即回退到远程，下一次资料补全再重新落盘。
    let authors = 0
    let tags = 0
    const clearAuthor = database.prepare(
        `UPDATE pixiv_authors
         SET cover_local_key = NULL, cover_fetched_at = 0
         WHERE cover_url = ? AND cover_local_key IS NOT NULL`,
    )
    const clearTag = database.prepare(
        `UPDATE pixiv_tags
         SET cover_local_key = NULL, cover_fetched_at = 0
         WHERE cover_url = ? AND cover_local_key IS NOT NULL`,
    )
    for (const url of removable) {
        authors += Number(clearAuthor.run(url).changes)
        tags += Number(clearTag.run(url).changes)
    }
    // 缓存里可能残留已不在 pack/目录中的键：只清本地封面键，不碰远程地址。
    for (const batch of chunk([...removedKeys])) {
        const placeholders = batch.map(() => '?').join(', ')
        database
            .prepare(
                `UPDATE pixiv_authors
                 SET cover_local_key = NULL, cover_fetched_at = 0
                 WHERE cover_local_key IN (${placeholders})`,
            )
            .run(...batch)
        database
            .prepare(
                `UPDATE pixiv_tags
                 SET cover_local_key = NULL, cover_fetched_at = 0
                 WHERE cover_local_key IN (${placeholders})`,
            )
            .run(...batch)
    }
    return {
        links: Number(links),
        cacheEntries,
        authors,
        tags,
    }
}
