/**
 * 通用 LRU 缓存（基于成熟库 lru-cache）。
 *
 * 引擎、桌面协议与缩略图 pack 都需要「有上限 + 按最近使用淘汰」的缓存，
 * 直接复用 lru-cache 的淘汰实现，统一条数与字节上限语义。
 */
import { LRUCache } from 'lru-cache'

/** 淘汰策略。 */
export interface LruOptions<V> {
    /** 最大条目数；省略表示不按条数限制 */
    readonly maxEntries?: number
    /** 最大字节数；需要同时提供 sizeOf */
    readonly maxBytes?: number
    /** 单条字节数估算 */
    readonly sizeOf?: (value: V) => number
}

/** 按最近使用顺序淘汰的缓存。 */
export class LruMap<K extends string, V extends NonNullable<unknown>> {
    /** 底层 lru-cache 实例。 */
    private readonly cache: LRUCache<K, V>

    /**
     * 创建 LRU 缓存。
     *
     * @param options 容量与字节上限
     */
    constructor(options: LruOptions<V>) {
        if (options.maxBytes !== undefined && options.sizeOf === undefined) {
            // 没有 sizeOf 时累计字节恒为 0，maxBytes 会静默失效，必须在构造期拒绝。
            throw new TypeError('LruMap: 配置 maxBytes 时必须同时提供 sizeOf')
        }
        const sizeOf = options.sizeOf
        this.cache = new LRUCache<K, V>({
            max: options.maxEntries ?? 0,
            maxSize: options.maxBytes ?? 0,
            ...(options.maxBytes !== undefined && sizeOf !== undefined
                ? { sizeCalculation: (value: V) => Math.max(1, Math.ceil(sizeOf(value))) }
                : {}),
        })
    }

    /** 当前缓存条目数。 */
    get size(): number {
        return this.cache.size
    }

    /**
     * 读取并刷新最近使用顺序。
     *
     * @param key 键
     * @returns 值；不存在时返回 undefined
     */
    get(key: K): V | undefined {
        return this.cache.get(key)
    }

    /**
     * 写入并淘汰超限条目。
     *
     * @param key 键
     * @param value 值
     * @returns this
     */
    set(key: K, value: V): this {
        this.cache.set(key, value)
        return this
    }

    /**
     * 删除条目。
     *
     * @param key 键
     * @returns 是否真的删除了条目
     */
    delete(key: K): boolean {
        return this.cache.delete(key)
    }

    /**
     * 判断是否存在。
     *
     * @param key 键
     * @returns 存在时为 true
     */
    has(key: K): boolean {
        return this.cache.has(key)
    }

    /** 清空缓存。 */
    clear(): void {
        this.cache.clear()
    }

    /**
     * 按最近使用顺序迭代键。
     *
     * @returns 键迭代器
     */
    keys(): IterableIterator<K> {
        return this.cache.rkeys()
    }

    /**
     * 按最近使用顺序迭代值。
     *
     * @returns 值迭代器
     */
    *values(): IterableIterator<V> {
        for (const key of this.cache.rkeys()) {
            const value = this.cache.peek(key)
            if (value !== undefined) {
                yield value
            }
        }
    }

    /**
     * 按最近使用顺序迭代键值对。
     *
     * @returns 键值对迭代器
     */
    *entries(): IterableIterator<[K, V]> {
        for (const key of this.cache.rkeys()) {
            const value = this.cache.peek(key)
            if (value !== undefined) {
                yield [key, value]
            }
        }
    }

    /**
     * 默认迭代键值对。
     *
     * @returns 键值对迭代器
     */
    [Symbol.iterator](): IterableIterator<[K, V]> {
        return this.entries()
    }
}
