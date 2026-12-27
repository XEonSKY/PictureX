import { createHash } from 'node:crypto'

/** 缓存键摘要长度：32 位十六进制足以在本地缓存内避免碰撞。 */
const CACHE_KEY_HASH_LENGTH = 32

/**
 * 计算 Pixiv 图片缓存键。
 *
 * 只对规范化后的 URL 求哈希，算法与既有图片缓存一致；URL 唯一即保证键唯一。
 * 独立成轻量模块，避免只读查询 worker 为算键引入 sharp、网络与文件系统依赖。
 *
 * @param url 规范化后的远程地址
 * @returns 32 位十六进制摘要
 */
export function pixivImageCacheKey(url: string): string {
    return createHash('sha256').update(url).digest('hex').slice(0, CACHE_KEY_HASH_LENGTH)
}
