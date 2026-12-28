import type { AppDatabase } from '../../data/database'
import type { PixivImageCache } from './image-cache'
import type { PixivClient } from './client'
import { refreshTagProfile } from './profile'

/** 单批处理的头像数：分批只为让出事件循环，不再限制单次补图总量。 */
const AVATAR_BATCH = 100
/** 单批处理的标签封面数。 */
const COVER_BATCH = 50
/** 单次启动最多补的作者头像数：15k 作者的逐条同步会长时间占用主线程与缓存库。 */
const MAX_AVATARS_PER_SYNC = 300
/** 单次启动最多补的标签封面数。 */
const MAX_COVERS_PER_SYNC = 100

/** 自动同步结果。 */
export interface ProfileImageSyncResult {
    /** 新落盘的作者头像数 */
    readonly authors: number
    /** 新落盘的标签推荐图数 */
    readonly tags: number
}

/**
 * 把资料表里记录的作者头像与标签推荐图同步到本地缓存。
 *
 * 只下载资料表里已有的 URL，不额外请求 Pixiv API；服务可用时在启动与资料库同步后
 * 静默补齐，离线打开时作者头像与标签图就能直接用本地签名地址。
 *
 * 每条记录都会过一遍 {@link PixivImageCache.ensure}：索引表里有行不代表 pack 里还有
 * 字节，包重建、配额淘汰或换目录都会留下指向已消失条目的记录。每次启动只按最近
 * 资料时间补有界的一批，避免上万作者逐条同步长时间占用主线程；其余图片由页面按需补齐。
 *
 * @param options 数据库与图片缓存
 * @returns 新落盘数量
 */
export async function syncPixivProfileImages(options: {
    readonly database: AppDatabase
    readonly cache: PixivImageCache
}): Promise<ProfileImageSyncResult> {
    const { database, cache } = options
    // 不能按「索引表里有没有这一行」判断：缓存行可能指向已被重建或淘汰的 pack 条目。
    // 全量走 ensure，命中时只读内存索引，真正的缺失才会回源。
    const authors = database
        .prepare(
            `SELECT avatar_url AS url FROM pixiv_authors
             WHERE avatar_url IS NOT NULL AND avatar_url <> ''
             GROUP BY avatar_url
             ORDER BY MAX(fetched_at) DESC
             LIMIT ?`,
        )
        .all(MAX_AVATARS_PER_SYNC) as unknown as { url: string }[]
    const tags = database
        .prepare(
            `SELECT cover_url AS url FROM pixiv_tags
             WHERE cover_source = 'pixpedia'
               AND cover_url IS NOT NULL AND cover_url <> ''
             GROUP BY cover_url
             ORDER BY MAX(cover_fetched_at) DESC
             LIMIT ?`,
        )
        .all(MAX_COVERS_PER_SYNC) as unknown as { url: string }[]

    /**
     * 让出事件循环，避免后台补图占满主进程与代理连接影响在线列表。
     *
     * @returns 让出后兑现
     */
    const yieldToLoop = (): Promise<void> =>
        new Promise((resolve) => {
            setTimeout(resolve, 0)
        })

    let cachedAuthors = 0
    for (let start = 0; start < authors.length; start += AVATAR_BATCH) {
        const batch = authors.slice(start, start + AVATAR_BATCH)
        for (const row of batch) {
            try {
                const entry = await cache.ensure({
                    partition: 'avatar',
                    url: row.url,
                    priority: 'background',
                })
                if (!entry.hit) {
                    cachedAuthors += 1
                }
            } catch {
                // 单张失败继续处理其余图片。
            }
        }
        await yieldToLoop()
    }
    let cachedTags = 0
    for (let start = 0; start < tags.length; start += COVER_BATCH) {
        const batch = tags.slice(start, start + COVER_BATCH)
        for (const row of batch) {
            try {
                const entry = await cache.ensure({
                    partition: 'cover',
                    url: row.url,
                    priority: 'background',
                })
                if (!entry.hit) {
                    cachedTags += 1
                }
            } catch {
                // 单张失败继续处理其余图片。
            }
        }
        await yieldToLoop()
    }
    return { authors: cachedAuthors, tags: cachedTags }
}

/** 每次后台补全标签推荐图的最大数量，避免一次启动打满上游配额。 */
const MAX_TAG_PROFILES = 8

/**
 * 为缺少标签详情图标的高频标签补全图标。
 *
 * 只处理本地作品数靠前、且还没有 `pixpedia` 来源图标的标签；每个标签走一次
 * 标签详情接口，把图标与译名一起写回，落盘后离线也能展示。
 * 失败只跳过该标签，不影响其它标签。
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
            `SELECT t.tag AS tag, COUNT(DISTINCT it.illust_id) AS works
             FROM main.pixiv_illust_tags AS it
             JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = it.pixiv_tag_id
             WHERE t.tag <> ''
               AND NOT EXISTS (
                   SELECT 1 FROM main.pixiv_tags AS profile
                   WHERE profile.tag = t.tag
                     AND profile.cover_source = 'pixpedia'
                     AND profile.cover_fetched_at > 0
               )
             GROUP BY t.tag
             ORDER BY works DESC, t.tag ASC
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
                priority: 'background',
                // 新鲜数据直接复用本地缓存，只有本地缺失或过期才回源。
                refresh: false,
            })
            completed += 1
        } catch {
            // 单个标签限流或上游删除时跳过，下次启动继续。
        }
    }
    return completed
}
