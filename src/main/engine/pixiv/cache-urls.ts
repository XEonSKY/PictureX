import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { signCacheUrl } from '../../../renderer/contracts/signing'
import type { AppDatabase } from '../data/database'
import { pixivCacheDir } from './paths'
import { probeProfileImage, profileImageDir } from './profile-pack'

/** 已落盘头像/封面的签名有效期：本地文件不变，长有效期可以少签几次。 */
const cachedImageTtlMs = 7 * 24 * 60 * 60 * 1000

/** 头像与封面两种资料图片分区。 */
export type CachedImagePartition = 'avatar' | 'cover'

/** 签名器创建参数。 */
export interface CachedImageUrlSignerOptions {
    /** 应用数据库：用来核对旧版单文件缓存行的扩展名 */
    readonly database: AppDatabase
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
 * 只有本地确实存在字节时才签名：索引表里的行不等于 pack 里的条目，包重建、配额
 * 淘汰或切换数据目录之后，旧行会指向已消失的切片。继续签名只会让页面先拿到 404、
 * 再回源重取；直接返回 null，渲染层就会走上游地址并在成功后重新落盘。
 *
 * @param options 数据库、数据目录与签名密钥
 * @returns 签名器
 */
export function createCachedImageUrlSigner(
    options: CachedImageUrlSignerOptions,
): CachedImageUrlSigner {
    const cacheRoot = pixivCacheDir(options.dataDir)
    const profileDir = profileImageDir(options.dataDir)
    const forgetRow = options.database.prepare('DELETE FROM pixiv_image_cache WHERE cache_key = ?')
    const readLegacyRow = options.database.prepare(
        'SELECT ext FROM pixiv_image_cache WHERE cache_key = ? AND partition = ? LIMIT 1',
    )

    /**
     * 签一个旧版单文件缓存；文件不在时返回 null。
     *
     * @param partition 资料图片分区
     * @param fileName 文件名（带扩展名）
     * @returns 签名地址或 null
     */
    const signLegacyFile = (partition: CachedImagePartition, fileName: string): string | null => {
        if (!existsSync(join(cacheRoot, partition, fileName))) {
            return null
        }
        return signCacheUrl(options.secret, `${partition}/${fileName}`, cachedImageTtlMs)
    }

    return (partition, key) => {
        const trimmed = key.trim()
        if (trimmed.length === 0) {
            return null
        }
        // 旧版本把头像/封面落成单文件，键里带扩展名。
        if (trimmed.includes('.')) {
            return signLegacyFile(partition, trimmed)
        }
        if (probeProfileImage(profileDir, partition, trimmed)) {
            return signCacheUrl(options.secret, `profile/${partition}/${trimmed}`, cachedImageTtlMs)
        }
        // pack 里没有这一条：清掉失效行，下一轮补图会把图片重新编码进 pack。
        const legacy = readLegacyRow.get(trimmed, partition) as { ext: string } | undefined
        forgetRow.run(trimmed)
        return legacy === undefined ? null : signLegacyFile(partition, `${trimmed}.${legacy.ext}`)
    }
}
