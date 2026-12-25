import {
    deletePixivCacheValue,
    deletePixivCacheValuesByPrefix,
    listPixivCacheValuesByPrefix,
    writePixivCacheValue,
} from './cache-db'
import { fromUnixSeconds, toUnixSeconds } from '../../data/util/time'

/** 在线结果缓存条目。 */
interface CacheEntry<T> {
    /** 写入时间 */
    readonly at: number
    /** 缓存值 */
    readonly value: T
}

/** 在线列表缓存；5 分钟内重复进入页面不再打上游，避免 429。 */
const cache = new Map<string, CacheEntry<unknown>>()

/** 默认缓存有效期。 */
const ttlMs = 5 * 60_000

/** 每日在线数据有效期：推荐、榜单、最新、热门标签、推荐画师、特辑等一天只主动回源一次。 */
const PIXIV_DAILY_CACHE_MS = 24 * 60 * 60_000

/** 过期条目在磁盘与内存中的保留上限：供「加载失败回退旧值」使用（7 天）。 */
const staleMaxMs = 7 * 24 * 60 * 60_000

/** 在线缓存调用选项。 */
export interface PixivOnlineCacheOptions {
    /** 覆盖默认有效期（毫秒）；用于更新频率低的资源（如官方特辑）。 */
    readonly ttlMs?: number
    /** 加载失败时是否回退到同键的旧缓存值；默认关闭。 */
    readonly staleIfError?: boolean
    /** 使用每日缓存语义：24 小时内直接命中；过期后先返回旧缓存并在后台刷新一次。 */
    readonly daily?: boolean
    /** 手动刷新：跳过新旧缓存等待上游并覆盖缓存。 */
    readonly refresh?: boolean
}

/** 缓存上限，超出时删除最旧条目。 */
const maxEntries = 64

/** 引擎数据目录；未配置时只驻留内存。 */
let storeDir: string | null = null

/** 是否已从磁盘加载。 */
let loaded = false

/** 缓存键。 */
const cacheKey = 'online-cache'

/** 同一缓存键的在途加载去重，避免首页多组件同时挂载重复打上游。 */
const inflight = new Map<string, Promise<unknown>>()

/**
 * 读取或写入在线结果缓存。
 *
 * - 新鲜期内直接返回缓存，不请求上游；
 * - daily 模式下过期缓存立即返回并后台刷新（第二天打开不白屏、不阻塞）；
 * - refresh 为 true 时强制等待上游并覆盖缓存。
 */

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
        const storedAt = toUnixSeconds(record.at)
        if (now - fromUnixSeconds(storedAt) >= staleMaxMs) {
            continue
        }
        cache.set(row.key.slice(cacheKey.length + 1), {
            at: fromUnixSeconds(storedAt),
            value: record.value,
        })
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
    const raw = { at: toUnixSeconds(entry.at), value: entry.value }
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
 * @param options 有效期与失败回退选项
 * @returns 缓存值或新加载的值
 */
export async function cachedPixivOnline<T>(
    key: string,
    loader: () => Promise<T>,
    options: PixivOnlineCacheOptions = {},
): Promise<T> {
    loadFromDisk()
    const now = Date.now()
    const effectiveTtl = options.ttlMs ?? (options.daily === true ? PIXIV_DAILY_CACHE_MS : ttlMs)
    const hit = cache.get(key) as CacheEntry<T> | undefined
    if (options.refresh !== true && hit && now - hit.at < effectiveTtl) {
        return hit.value
    }
    const staleUsable = hit && now - hit.at < staleMaxMs
    const store = (value: T): void => {
        const entry: CacheEntry<T> = { at: Date.now(), value }
        cache.set(key, entry)
        if (cache.size > maxEntries) {
            const oldest = [...cache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
            if (oldest) {
                cache.delete(oldest[0])
                removeEntry(oldest[0])
            }
        }
        persistEntry(key, entry)
    }
    const load = (): Promise<T> => {
        const existing = inflight.get(key) as Promise<T> | undefined
        if (existing) {
            return existing
        }
        const pending = loader()
            .then((value) => {
                store(value)
                return value
            })
            .finally(() => {
                if (inflight.get(key) === pending) {
                    inflight.delete(key)
                }
            })
        inflight.set(key, pending)
        return pending
    }
    // 每日数据过期后先回旧值，后台静默刷新一次：第二天首屏不再等待上游。
    if (options.refresh !== true && options.daily === true && staleUsable && hit) {
        const background = load()
        void background.catch(() => {
            // 后台刷新失败保留旧缓存，下次过期请求再试。
        })
        return hit.value
    }
    try {
        return await load()
    } catch (error) {
        // 低频资源回退旧值：网络抖动或上游限流时不出现空窗。
        if (options.staleIfError === true && staleUsable && hit) {
            return hit.value
        }
        throw error
    }
}

/** 清空在线缓存（同步完成或退出登录后调用）。 */
export function clearPixivOnlineCache(): void {
    cache.clear()
    inflight.clear()
    if (storeDir) {
        deletePixivCacheValuesByPrefix(storeDir, `${cacheKey}:`)
    }
}
