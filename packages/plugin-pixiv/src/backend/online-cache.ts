import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

/** 持久化文件路径；未配置时只驻留内存。 */
let cacheFile: string | null = null

/** 是否已从磁盘加载。 */
let loaded = false

/**
 * 配置在线缓存的持久化位置，并加载上次的内容。
 *
 * @param dataDir 数据目录
 * @returns 无
 */
export function configurePixivOnlineCache(dataDir: string): void {
    cacheFile = join(dataDir, 'cache', 'pixiv-online-cache.json')
    loaded = false
    loadFromDisk()
}

/** 从磁盘加载历史缓存。 */
function loadFromDisk(): void {
    if (loaded || !cacheFile || !existsSync(cacheFile)) {
        loaded = true
        return
    }
    loaded = true
    try {
        const raw = JSON.parse(readFileSync(cacheFile, 'utf8')) as unknown
        if (!Array.isArray(raw)) {
            return
        }
        const now = Date.now()
        for (const item of raw) {
            const record = item as { key?: unknown; at?: unknown; value?: unknown }
            if (typeof record.key !== 'string' || typeof record.at !== 'number') {
                continue
            }
            if (now - record.at >= ttlMs) {
                continue
            }
            cache.set(record.key, { at: record.at, value: record.value })
        }
    } catch {
        // 缓存损坏时按空缓存处理，不影响正常请求。
    }
}

/** 把当前缓存写回磁盘。 */
function persist(): void {
    if (!cacheFile) {
        return
    }
    try {
        mkdirSync(dirname(cacheFile), { recursive: true })
        const rows = [...cache.entries()].map(([key, entry]) => ({
            key,
            at: entry.at,
            value: entry.value,
        }))
        writeFileSync(cacheFile, JSON.stringify(rows), 'utf8')
    } catch {
        // 缓存写失败不影响请求结果。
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
    cache.set(key, { at: now, value })
    if (cache.size > maxEntries) {
        const oldest = [...cache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
        if (oldest) {
            cache.delete(oldest[0])
        }
    }
    persist()
    return value
}

/** 清空在线缓存（同步完成或退出登录后调用）。 */
export function clearPixivOnlineCache(): void {
    cache.clear()
    persist()
}
