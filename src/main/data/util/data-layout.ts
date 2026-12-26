/**
 * 运行时数据目录（<dataDir>）规范布局。
 *
 * 顶层只保留目标布局：
 * - 根数据库：`app.db`、`thumbs.cache.db`、`video.cache.db`、`pixiv.db`、`pixiv.cache.db`、`link.db`
 * - `cache/`：可重建的派生缓存（thumbs / video / pixiv）
 * - `backups/`、`logs/`
 */
import { join } from 'node:path'

/** 运行时数据目录顶层子目录规范名（单一来源）。 */
export const DATA_LAYOUT_DIRS = {
    /** 可重建的派生缓存 */
    cache: 'cache',
    /** 引擎日志 */
    logs: 'logs',
    /** 迁移前的整库备份 */
    backups: 'backups',
    /** 缩略图 pack 子目录 */
    thumbs: 'thumbs',
    /** 视频缓存子目录 */
    video: 'video',
    /** Pixiv 缓存子目录 */
    pixiv: 'pixiv',
} as const

/** 缩略图 pack 相对数据目录的位置：归入 cache，不再单独占用顶层 thumbs 目录。 */
export const THUMB_PACKS_RELATIVE_DIR = join(DATA_LAYOUT_DIRS.cache, 'thumbs')
