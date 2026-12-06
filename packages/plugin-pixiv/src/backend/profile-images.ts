import type { AppDatabase } from '@picturex/core/db'
import type { PixivImageCache } from './image-cache'
import type { PixivClient } from './client'
import { refreshTagProfile } from './profile'

/** 单次自动同步最多处理的作者数。 */
const MAX_AUTHORS = 60
/** 单次自动同步最多处理的标签数。 */
const MAX_TAGS = 12

/** 自动同步结果。 */
export interface ProfileImageSyncResult {
    /** 新落盘的作者头像数 */
    readonly authors: number
    /** 新落盘的标签推荐图数 */
    readonly tags: number
}

/**
 * 把已记录但尚未落盘的作者头像与标签推荐图同步到本地缓存。
 *
 * 只下载资料表里已有的 URL，不额外请求 Pixiv API；服务可用时在启动与资料库同步后
 * 静默补齐，离线打开时作者头像与标签图就能直接用本地签名地址。
 *
 * @param options 数据库与图片缓存
 * @returns 新落盘数量
 */
export async function syncPixivProfileImages(options: {
    readonly database: AppDatabase
    readonly cache: PixivImageCache
}): Promise<ProfileImageSyncResult> {
    const { database, cache } = options
    const authors = database
        .prepare(
            `SELECT DISTINCT avatar_url AS url FROM pixiv_authors
             WHERE avatar_url IS NOT NULL AND avatar_url <> ''
               AND NOT EXISTS (
                   SELECT 1 FROM pixiv_image_cache cache
                   WHERE cache.partition = 'avatar' AND cache.url = pixiv_authors.avatar_url
               )
             LIMIT ?`,
        )
        .all(MAX_AUTHORS) as unknown as { url: string }[]
    const tags = database
        .prepare(
            `SELECT DISTINCT cover_url AS url FROM pixiv_tags
             WHERE cover_url IS NOT NULL AND cover_url <> ''
               AND NOT EXISTS (
                   SELECT 1 FROM pixiv_image_cache cache
                   WHERE cache.partition = 'cover' AND cache.url = pixiv_tags.cover_url
               )
             LIMIT ?`,
        )
        .all(MAX_TAGS) as unknown as { url: string }[]

    let cachedAuthors = 0
    let cachedTags = 0
    for (const row of authors) {
        try {
            await cache.ensure({ partition: 'avatar', url: row.url })
            cachedAuthors += 1
        } catch {
            // 单张失败继续处理其余图片。
        }
        // 后台补图让出事件循环，避免占满主进程与代理连接影响在线列表。
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20))
    }
    for (const row of tags) {
        try {
            await cache.ensure({ partition: 'cover', url: row.url })
            cachedTags += 1
        } catch {
            // 单张失败继续处理其余图片。
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 20))
    }
    return { authors: cachedAuthors, tags: cachedTags }
}

/** 每次后台补全标签推荐图的最大数量，避免一次启动打满上游配额。 */
const MAX_TAG_PROFILES = 8

/**
 * 为缺少本地代表图的高频标签补全推荐图。
 *
 * 只处理本地作品数靠前的标签；每个标签复用一次标签搜索，把译名与推荐图一起写回，
 * 推荐图落盘后离线也能展示。失败只跳过该标签，不影响其它标签。
 *
 * @param options 数据库、客户端与图片缓存
 * @returns 补全成功的标签数
 */
export async function refreshMissingPixivTagCovers(options: {
    readonly database: AppDatabase
    readonly client: PixivClient
    readonly cache: PixivImageCache
}): Promise<number> {
    const rows = options.database
        .prepare(
            `SELECT tag.value AS tag, COUNT(*) AS works
             FROM pixiv_illusts AS w, json_each(w.tags_json) AS tag
             WHERE tag.value <> ''
               AND NOT EXISTS (
                   SELECT 1 FROM pixiv_tags AS profile
                   JOIN pixiv_image_cache AS cache
                     ON cache.partition = 'cover' AND cache.url = profile.cover_url
                   WHERE profile.tag = tag.value
               )
             GROUP BY tag.value
             ORDER BY works DESC, tag.value ASC
             LIMIT ?`,
        )
        .all(MAX_TAG_PROFILES) as unknown as { tag: string; works: number }[]
    let completed = 0
    for (const row of rows) {
        try {
            await refreshTagProfile({
                database: options.database,
                tag: row.tag,
                client: options.client,
                cache: options.cache,
                refresh: true,
            })
            completed += 1
        } catch {
            // 单个标签限流或上游删除时跳过，下次启动继续。
        }
    }
    return completed
}
