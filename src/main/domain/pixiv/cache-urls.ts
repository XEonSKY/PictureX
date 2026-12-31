import { signCacheUrl } from '../../../renderer/contracts/signing'
import { probeProfileImage } from './profile-pack'

/** 已落盘头像/封面的签名有效期。 */
const cachedImageTtlMs = 7 * 24 * 60 * 60 * 1000

/** 头像与封面两种资料图片分区。 */
type CachedImagePartition = 'avatar' | 'cover'

/** 签名器创建参数。 */
export interface CachedImageUrlSignerOptions {
    /** 引擎数据目录 */
    readonly dataDir: string
    /** 媒体签名密钥 */
    readonly secret: string
}

/** 把缓存键签成可直接放进 img.src 的地址；本地没有这一条时返回 null。 */
export type CachedImageUrlSigner = (partition: CachedImagePartition, key: string) => string | null

/**
 * 创建头像/封面缓存地址签名器。
 *
 * @param options 数据库、数据目录与签名密钥
 * @returns 签名器
 */
export function createCachedImageUrlSigner(
    options: CachedImageUrlSignerOptions,
): CachedImageUrlSigner {
    return (partition, key) => {
        const trimmed = key.trim()
        if (trimmed.length === 0) {
            return null
        }
        if (probeProfileImage(options.dataDir, partition, trimmed)) {
            return signCacheUrl(options.secret, `profile/${partition}/${trimmed}`, cachedImageTtlMs)
        }
        return null
    }
}
