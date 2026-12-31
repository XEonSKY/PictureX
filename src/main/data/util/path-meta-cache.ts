import { LruMap } from './lru'

/** 带时间戳的缓存条目。 */
interface CacheEntry<V> {
    readonly at: number
    readonly value: V
}

/** PathMetaCache 选项。 */
export interface PathMetaCacheOptions {
    /** 最大条目数 */
    readonly maxEntries?: number
    /** 默认 TTL 毫秒 */
    readonly ttlMs?: number
    /** 单条字节估算（用于总字节上限） */
    readonly sizeOf?: (value: unknown) => number
    /** 总字节上限 */
    readonly maxBytes?: number
}

/**
 * 通用路径元数据缓存：按「路径 + 条件」缓存 stat/存在性/头段检查结果，
 * 用 TTL 与显式失效事件控制过期，替代散落在热路径的 existsSync/statSync。
 */
export class PathMetaCache<V> {
    private readonly entries: LruMap<string, CacheEntry<V>>
    private readonly ttlMs: number
    private readonly now: () => number

    /**
     * @param options 容量、TTL 与可注入时钟
     * @param now 当前时间提供器，测试可注入
     */
    constructor(options: PathMetaCacheOptions = {}, now: () => number = Date.now) {
        this.entries = new LruMap({
            maxEntries: options.maxEntries ?? 2048,
            ...(options.maxBytes === undefined
                ? {}
                : {
                      maxBytes: options.maxBytes,
                      sizeOf: (entry: CacheEntry<V>) => options.sizeOf?.(entry.value) ?? 1,
                  }),
        })
        this.ttlMs = options.ttlMs ?? 250
        this.now = now
    }

    /**
     * 读取未过期条目。
     *
     * @param key 缓存键
     * @param ttlMs 覆盖 TTL（毫秒）
     * @returns 命中值；缺失或过期时为 undefined
     */
    get(key: string, ttlMs = this.ttlMs): V | undefined {
        const entry = this.entries.get(key)
        if (entry === undefined) {
            return undefined
        }
        if (this.now() - entry.at > ttlMs) {
            this.entries.delete(key)
            return undefined
        }
        return entry.value
    }

    /**
     * 写入缓存，自动按 LRU/字节上限淘汰。
     *
     * @param key 缓存键
     * @param value 值
     * @param at 写入时间，默认当前时间
     * @returns 无
     */
    set(key: string, value: V, at = this.now()): void {
        this.entries.set(key, { at, value })
    }

    /**
     * 失效指定路径前缀；省略前缀时清空全部。
     *
     * @param pathPrefix 路径前缀
     * @returns 无
     */
    invalidate(pathPrefix?: string): void {
        if (pathPrefix === undefined) {
            this.entries.clear()
            return
        }
        for (const key of [...this.entries.keys()]) {
            const path = key.split('\u0000', 1)[0] ?? key
            if (path === pathPrefix || path.startsWith(pathPrefix)) {
                this.entries.delete(key)
            }
        }
    }

    /** @returns 当前条目数 */
    get size(): number {
        return this.entries.size
    }
}
