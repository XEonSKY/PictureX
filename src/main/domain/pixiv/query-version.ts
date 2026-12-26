import type { AppDatabase } from '../../data/database'
import { getAlbumStoreRevision } from '../../data/album/album-store'
import { getAlbumRegistryRevision } from '../../data/album/registry'

/** Pixiv 资料库写入代次：任何对 pixiv 主表的写语句执行后递增，供聚合查询缓存失效。 */
let pixivDataRevision = 0

/**
 * 标记 Pixiv 资料库已写入。
 *
 * @returns 无
 */
export function bumpPixivDataRevision(): void {
    pixivDataRevision += 1
}

/**
 * 读取 Pixiv 资料库写入代次。
 *
 * @returns 当前代次
 */
export function getPixivDataRevision(): number {
    return pixivDataRevision
}

/** 每库的聚合缓存：签名不一致时整体作废。 */
const aggregateCaches = new WeakMap<AppDatabase, { sig: string; entries: Map<string, unknown> }>()

/**
 * 计算聚合缓存签名。
 *
 * 写入代次覆盖经模块包装的写语句；五张表的行数兜底覆盖导入、导出恢复等直接走底层连接
 * 或外部写入的路径（测试里直接写 pixiv.db 同样会被识别）。
 *
 * @param database Pixiv 资料库连接
 * @returns 签名字符串
 */
function aggregateSignature(database: AppDatabase): string {
    const row = database
        .prepare(
            `SELECT
                 (SELECT COUNT(*) FROM main.pixiv_illusts) AS works,
                 (SELECT COUNT(*) FROM main.pixiv_illust_tags) AS illust_tags,
                 (SELECT COUNT(*) FROM main.pixiv_tags) AS tags,
                 (SELECT COUNT(*) FROM main.pixiv_illust_pages) AS pages,
                 (SELECT COUNT(*) FROM main.pixiv_authors) AS authors`,
        )
        .get() as Record<string, number> | undefined
    return `${String(getPixivDataRevision())}|${String(getAlbumStoreRevision())}|${String(getAlbumRegistryRevision())}|${String(row?.['works'] ?? 0)}|${String(row?.['illust_tags'] ?? 0)}|${String(row?.['tags'] ?? 0)}|${String(row?.['pages'] ?? 0)}|${String(row?.['authors'] ?? 0)}`
}

/**
 * 读取或计算一个按版本失效的聚合结果。
 *
 * @typeParam T 聚合结果类型
 * @param database Pixiv 资料库连接
 * @param key 查询键（须包含全部查询参数）
 * @param compute 未命中时的计算函数
 * @returns 聚合结果
 */
export function cachedAggregate<T>(database: AppDatabase, key: string, compute: () => T): T {
    const sig = aggregateSignature(database)
    let cache = aggregateCaches.get(database)
    if (cache === undefined || cache.sig !== sig) {
        cache = { sig, entries: new Map() }
        aggregateCaches.set(database, cache)
    }
    if (cache.entries.has(key)) {
        return cache.entries.get(key) as T
    }
    const value = compute()
    if (cache.entries.size >= 64) {
        cache.entries.clear()
    }
    cache.entries.set(key, value)
    return value
}
