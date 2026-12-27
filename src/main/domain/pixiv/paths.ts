import { join } from 'node:path'
import { DATA_LAYOUT_DIRS } from '../../data/util/data-layout'
import { userDataDir } from '../../data/util/system-dir'

/**
 * 计算作品导出目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `cache/pixiv/exports` 绝对路径
 */
export function pixivExportDir(engineDataDir: string): string {
    return join(engineDataDir, DATA_LAYOUT_DIRS.cache, DATA_LAYOUT_DIRS.pixiv, 'exports')
}

/**
 * 计算 Pixiv 图片缓存目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `cache/pixiv` 绝对路径
 */
export function pixivCacheDir(engineDataDir: string): string {
    return join(engineDataDir, DATA_LAYOUT_DIRS.cache, DATA_LAYOUT_DIRS.pixiv)
}

/**
 * 计算凭据文件路径（位于 Electron userData）。
 *
 * @param engineDataDir 引擎数据目录
 * @returns userData 下 `pixiv.json` 绝对路径
 */
export function pixivCredentialsFile(engineDataDir: string): string {
    return join(userDataDir(engineDataDir), 'pixiv.json')
}

/**
 * 计算 Pixiv 缓存数据库路径。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `pixiv.cache.db` 绝对路径
 */
export function pixivCacheDbPath(engineDataDir: string): string {
    return join(engineDataDir, 'pixiv.cache.db')
}
