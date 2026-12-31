/**
 * 缩略图 pack 的路径与档位定义。
 *
 * pack 位于 `<dataDir>/cache/thumbs/<size>px.<part>.pack`。
 */
import { basename, dirname, join } from 'node:path'
import { readdirSync } from 'node:fs'
import { THUMB_PACKS_RELATIVE_DIR } from '../../util/data-layout'
import type { ThumbnailTier } from '../../../../renderer/contracts/thumbnail-sizes'

/** 缩略图尺寸档位。 */
export type ThumbSize = ThumbnailTier

/** 单个 pack 分片的最大字节数（4GB）。 */
/**
 * 公开接口。
 * @public
 */
export const thumbPackMaxBytes = 4 * 1024 * 1024 * 1024

/**
 * 从缓存根解析数据根。
 *
 * @param cacheRootOrDataDir 缓存根或数据根
 * @returns 数据根绝对路径
 */
function thumbDataDir(cacheRootOrDataDir: string): string {
    return basename(cacheRootOrDataDir) === 'cache'
        ? dirname(cacheRootOrDataDir)
        : cacheRootOrDataDir
}

/**
 * 计算某个档位、某个分片的 pack 文件路径。
 *
 * @param cacheRootOrDataDir 缓存根或数据根
 * @param size 尺寸档位
 * @param part 分片序号（默认 0）
 * @returns pack 绝对路径
 */
export function thumbPackPath(cacheRootOrDataDir: string, size: ThumbSize, part = 0): string {
    return join(
        thumbDataDir(cacheRootOrDataDir),
        THUMB_PACKS_RELATIVE_DIR,
        `${String(size)}px.${String(part)}.pack`,
    )
}

/**
 * 列出某档位已存在的 pack 分片序号（升序）。
 *
 * @param cacheRootOrDataDir 缓存根或数据根
 * @param size 尺寸档位
 * @returns 分片序号列表
 */
/**
 * 公开接口。
 * @public
 */
export function listThumbPackParts(cacheRootOrDataDir: string, size: ThumbSize): number[] {
    const directory = join(thumbDataDir(cacheRootOrDataDir), THUMB_PACKS_RELATIVE_DIR)
    try {
        const pattern = new RegExp(`^${String(size)}px\\.(\\d+)\\.pack$`)
        return readdirSync(directory)
            .map((name) => pattern.exec(name)?.[1])
            .filter((part): part is string => part !== undefined)
            .map(Number)
            .sort((left, right) => left - right)
    } catch {
        return []
    }
}
