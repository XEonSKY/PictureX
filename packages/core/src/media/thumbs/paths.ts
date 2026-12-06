/**
 * 缩略图 pack 的路径与档位定义。
 *
 * 单独成文件是为了让「完整性校验」模块只依赖路径与类型，不反向依赖缓存读写，
 * 避免 cache、integrity、read 之间形成循环导入。
 */
import { join } from 'node:path'

/** 缩略图尺寸档位。 */
export type ThumbSize = 64 | 256 | 1024 | 2048 | 4096

/**
 * 计算某个档位的 pack 文件路径。
 *
 * @param cacheRoot 缓存目录
 * @param size 尺寸档位
 * @returns pack 绝对路径
 */
export function thumbPackPath(cacheRoot: string, size: ThumbSize): string {
    return join(cacheRoot, 'thumbs', `pack-${String(size)}.pack`)
}
