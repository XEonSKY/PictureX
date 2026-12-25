/**
 * 通用 LRU 缓存。
 *
 * 引擎、桌面协议与缩略图 pack 都需要「有上限 + 按最近使用淘汰」的缓存，
 * 各自手写 `keys().next()` 只会让容量语义分叉；这里提供一份带条数与
 * 字节上限的实现，`get` 命中即刷新顺序。
 */

/** 淘汰策略。 */
export interface LruOptions<V> {
    /** 最大条目数；省略表示不按条数限制 */
    readonly maxEntries?: number
    /** 最大字节数；需要同时提供 sizeOf */
    readonly maxBytes?: number
    /** 单条字节数估算 */
    readonly sizeOf?: (value: V) => number
}

/** 按最近使用顺序淘汰的 Map。 */
export class LruMap<K, V> extends Map<K, V> {
    /** 当前累计字节数。 */
    private bytes = 0

    /**
     * 创建 LRU 缓存。
     *
     * @param options 容量与字节上限
     */
    constructor(private readonly options: LruOptions<V>) {
        super()
        if (options.maxBytes !== undefined && options.sizeOf === undefined) {
            // 没有 sizeOf 时累计字节恒为 0，maxBytes 会静默失效，必须在构造期拒绝。
            throw new TypeError('LruMap: 配置 maxBytes 时必须同时提供 sizeOf')
        }
    }

    /**
     * 读取并刷新最近使用顺序。
     *
     * @param key 键
     * @returns 值；不存在时返回 undefined
     */
    override get(key: K): V | undefined {
        const value = super.get(key)
        if (value === undefined) {
            return undefined
        }
        // 重新插入一次把它移到队尾；Map 的插入顺序就是 LRU 顺序。
        super.delete(key)
        super.set(key, value)
        return value
    }

    /**
     * 写入并淘汰超限条目。
     *
     * @param key 键
     * @param value 值
     * @returns this
     */
    override set(key: K, value: V): this {
        if (super.has(key)) {
            this.bytes -= this.sizeOfValue(super.get(key) as V)
            super.delete(key)
        }
        super.set(key, value)
        this.bytes += this.sizeOfValue(value)
        this.evict()
        return this
    }

    /**
     * 删除并维护字节计数。
     *
     * @param key 键
     * @returns 是否真的删除了条目
     */
    override delete(key: K): boolean {
        if (!super.has(key)) {
            return false
        }
        this.bytes -= this.sizeOfValue(super.get(key) as V)
        return super.delete(key)
    }

    /** 清空缓存。 */
    override clear(): void {
        this.bytes = 0
        super.clear()
    }

    /**
     * 估算单条字节数。
     *
     * @param value 值
     * @returns 字节数；未配置时按 0 计
     */
    private sizeOfValue(value: V): number {
        return this.options.sizeOf ? this.options.sizeOf(value) : 0
    }

    /** 淘汰超出上限的最旧条目。 */
    private evict(): void {
        const maxEntries = this.options.maxEntries
        const maxBytes = this.options.maxBytes
        while (
            (maxEntries !== undefined && this.size > maxEntries) ||
            (maxBytes !== undefined && this.bytes > maxBytes)
        ) {
            const oldest = this.keys().next().value
            if (oldest === undefined) {
                return
            }
            const value = super.get(oldest) as V
            super.delete(oldest)
            this.bytes -= this.sizeOfValue(value)
        }
    }
}
