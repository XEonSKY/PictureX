/**
 * 缩略图缺失负缓存。
 *
 * 整页缩略图尚未生成时，浏览器会为每个格子发一次请求；没有负缓存就会
 * 对同一批档位反复 stat 与查库。这里记录近期确认缺失的键，并允许写入方主动清空。
 */

/** 缺失记录：键 → 过期时间。 */
const entries = new Map<string, number>()

/**
 * 构造负缓存键：读取方与写入方共用，避免两侧拼串漂移。
 *
 * @param cacheRoot 缓存根目录
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 尺寸档位
 * @returns 负缓存键
 */
export function thumbMissKey(
    cacheRoot: string,
    albumId: string,
    assetSeq: number,
    size: number,
): string {
    return `${cacheRoot}|${albumId}:${String(assetSeq)}:${String(size)}`
}

/** 记录保留时长：够挡住同一屏的重试，又不至于让新生成的缩略图长期不可见。 */
const ttlMs = 5_000

/** 记录条数上限，避免长会话无限增长。 */
const limit = 4096

/**
 * 记录一次缺失。
 *
 * @param key 缓存键
 * @param now 当前时间
 * @returns 无
 */
export function rememberThumbMiss(key: string, now: number): void {
    if (entries.size >= limit) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) {
            entries.delete(oldest)
        }
    }
    entries.set(key, now + ttlMs)
}

/**
 * 判断近期是否已确认缺失。
 *
 * @param key 缓存键
 * @param now 当前时间
 * @returns 是否命中负缓存
 */
export function isRecentThumbMiss(key: string, now: number): boolean {
    const expiresAt = entries.get(key)
    if (expiresAt === undefined) {
        return false
    }
    if (expiresAt <= now) {
        entries.delete(key)
        return false
    }
    return true
}

/**
 * 清空负缓存。
 *
 * 垃圾回收或切换数据目录后必须调用，否则刚生成的缩略图会被上一次的缺失结论挡住。
 *
 * @returns 无
 */
export function clearThumbNegativeCache(): void {
    entries.clear()
}

/**
 * 按 key 精确删除一条缺失记录。
 *
 * 单张缩略图落盘后只需撤销它自己的缺失结论，整页其它键的记录保留。
 *
 * @param key 缓存键
 * @returns 无
 */
export function forgetThumbMiss(key: string): void {
    entries.delete(key)
}
