/**
 * 运行时数据目录（<dataDir>）规范布局与旧版清理。
 *
 * 顶层只保留以下类别（其余均为旧版本无兼容残留，启动时直接删除）：
 * - 根文件：`app.db`、`thumbs.db`、`machine.json`、`credentials.key`
 * - `cache/`：可重建的派生缓存（thumbs / video-frame / video-transcode / video-sprite / remote / edit-export）
 * - `pixiv/`：Pixiv 数据（cache.db、profile、thumbs、original、tmp、exports、backup）
 * - `link/<albumId>/`：关联/散装相册数据
 * - `logs/`、`albums/`、`exports/`
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'

/** 运行时数据目录顶层子目录规范名（单一来源）。 */
export const DATA_LAYOUT_DIRS = {
    /** 可重建的派生缓存 */
    cache: 'cache',
    /** 引擎日志 */
    logs: 'logs',
    /** 关联/散装相册数据根 */
    link: 'link',
    /** 默认相册根 */
    albums: 'albums',
    /** 导出产物 */
    exports: 'exports',
    /** Pixiv 内置模块数据 */
    pixiv: 'pixiv',
} as const

/** 缩略图 pack 相对数据目录的位置：归入 cache，不再单独占用顶层 thumbs 目录。 */
export const THUMB_PACKS_RELATIVE_DIR = join(DATA_LAYOUT_DIRS.cache, 'thumbs')

/** 旧版无兼容数据条目（相对 dataDir）；启动时递归删除，失败留待下次启动。 */
export const LEGACY_DATA_ENTRIES = [
    // 旧版缩略图 pack 目录：已迁到 cache/thumbs。
    'thumbs',
    // 旧插件体系的宿主数据目录：Pixiv 已是内置模块，不再有 plugin-data/pixiv 这类套娃目录。
    'plugin-data',
    // 旧 Pixiv 缓存位置（已迁到 pixiv/ 下的 pack 与 cache.db）。
    'cache/pixiv',
    'cache/pixiv-download',
    'cache/pixiv-page',
    'cache/pixiv-online-cache.json',
    'pixiv.json',
    // 旧 Pixiv cache 分区与 WAL 残留（图片已全部走 pack 目录）。
    'pixiv/cache',
    'pixiv/cache.db-wal',
    'pixiv/cache.db-shm',
    // AI 能力已整体移除：旧版模型下载目录不再使用。
    'models',
] as const

/**
 * 清理运行时数据目录中的旧版无用条目。
 *
 * @param dataDir 运行时数据目录绝对路径
 * @returns 无
 */
export function cleanupLegacyDataLayout(dataDir: string): void {
    for (const relative of LEGACY_DATA_ENTRIES) {
        try {
            rmSync(join(dataDir, relative), { recursive: true, force: true })
        } catch {
            // 文件被占用或权限不足时保留，下次启动再清理，不影响本次运行。
        }
    }
}
