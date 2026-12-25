/**
 * 缩略图 pack 的路径与档位定义。
 *
 * 单独成文件是为了让「完整性校验」模块只依赖路径与类型，不反向依赖缓存读写，
 * 避免 cache、integrity、read 之间形成循环导入。
 */
import { basename, dirname, join } from 'node:path'
import { THUMB_PACKS_RELATIVE_DIR } from '../../util/data-layout'

/** 缩略图尺寸档位。 */
export type ThumbSize = 64 | 256 | 1024 | 2048 | 4096

/**
 * 从兼容参数里解析数据根。
 *
 * 旧调用方传的是 `<dataDir>/cache`；新调用方直接传数据根。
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
 * 计算某个档位的 pack 文件路径。
 *
 * @param cacheRootOrDataDir 缓存根或数据根
 * @param size 尺寸档位
 * @returns pack 绝对路径
 */
export function thumbPackPath(cacheRootOrDataDir: string, size: ThumbSize): string {
    return join(
        thumbDataDir(cacheRootOrDataDir),
        THUMB_PACKS_RELATIVE_DIR,
        `pack-${String(size)}.pack`,
    )
}
