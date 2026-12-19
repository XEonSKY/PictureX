import {
    deletePixivCacheValue,
    deletePixivCacheValuesByPrefix,
    listPixivCacheValuesByPrefix,
    writePixivCacheValue,
} from './cache-db'

/** 在线结果缓存条目。 */
interface CacheEntry<T> {
    /** 写入时间 */
    readonly at: number
    /** 缓存值 */
    readonly value: T
}

/** 在线列表缓存；5 分钟内重复进入页面不再打上游，避免 429。 */
const cache = new Map<string, CacheEntry<unknown>>()

/** 缓存有效期。 */
const ttlMs = 5 * 60_000

/** 缓存上限，超出时删除最旧条目。 */
const maxEntries = 64

/** 引擎数据目录；未配置时只驻留内存。 */
let storeDir: string | null = null

/** 是否已从磁盘加载。 */
let loaded = false

/** 缓存键。 */
const cacheKey = 'online-cache'

/**
 * 配置在线缓存的持久化位置，并加载上次的内容。
 *
 * @param dataDir 引擎数据目录
 * @returns 无
 */
export function configurePixivOnlineCache(dataDir: string): void {
    storeDir = dataDir
    loaded = false
    loadFromDisk()
}

/** 单个缓存条目的持久化键前缀（按条目分 key 写入，避免每次全量序列化 64 条，PIX-20）。 */
function entryKey(key: string): string {
    return `${cacheKey}:${key}`
}

/** 单条缓存值序列化后的体积上限：超出不落盘，避免超大列表撑大缓存库（PIX-20）。 */
const maxEntryBytes = 512 * 1024

/** 从缓存库加载历史缓存。 */
function loadFromDisk(): void {
    if (loaded || !storeDir) {
        loaded = true
        return
    }
    loaded = true
    const rows = listPixivCacheValuesByPrefix(storeDir, `${cacheKey}:`)
    const now = Date.now()
    for (const row of rows) {
        const record = row.value as { at?: unknown; value?: unknown } | null
        if (!record || typeof record.at !== 'number') {
            continue
        }
        if (now - record.at >= ttlMs) {
            continue
        }
        cache.set(row.key.slice(cacheKey.length + 1), { at: record.at, value: record.value })
    }
}

/**
 * 持久化单个条目。
 *
 * @param key 逻辑缓存键
 * @param entry 条目
 * @returns 无
 */
function persistEntry(key: string, entry: CacheEntry<unknown>): void {
    if (!storeDir) {
        return
    }
    const raw = { at: entry.at, value: entry.value }
    try {
        if (JSON.stringify(raw).length > maxEntryBytes) {
            return
        }
    } catch {
        return
    }
    writePixivCacheValue(storeDir, entryKey(key), raw)
}

/**
 * 删除单个持久化条目。
 *
 * @param key 逻辑缓存键
 * @returns 无
 */
function removeEntry(key: string): void {
    if (storeDir) {
        deletePixivCacheValue(storeDir, entryKey(key))
    }
}

/**
 * 读取或写入在线结果缓存。
 *
 * @param key 缓存键
 * @param loader 未命中时的加载函数
 * @returns 缓存值或新加载的值
 */
export async function cachedPixivOnline<T>(key: string, loader: () => Promise<T>): Promise<T> {
    loadFromDisk()
    const now = Date.now()
    const hit = cache.get(key) as CacheEntry<T> | undefined
    if (hit && now - hit.at < ttlMs) {
        return hit.value
    }
    const value = await loader()
    const entry: CacheEntry<T> = { at: now, value }
    cache.set(key, entry)
    if (cache.size > maxEntries) {
        const oldest = [...cache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
        if (oldest) {
            cache.delete(oldest[0])
            removeEntry(oldest[0])
        }
    }
    persistEntry(key, entry)
    return value
}

/** 清空在线缓存（同步完成或退出登录后调用）。 */
export function clearPixivOnlineCache(): void {
    cache.clear()
    if (storeDir) {
        deletePixivCacheValuesByPrefix(storeDir, `${cacheKey}:`)
    }
}
