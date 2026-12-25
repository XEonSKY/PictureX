import { join } from 'node:path'
import { DATA_LAYOUT_DIRS } from '../../data/util/data-layout'

/**
 * Pixiv 模块的存储布局。
 *
 * Pixiv 数据统一放在引擎数据目录的 `pixiv` 下，与宿主缓存分离：
 * - `pixiv.json`：登录凭据（0600，独立文件）
 * - `cache.db`：在线结果与头像/封面索引（SQLite）
 * - `profile`：头像/封面 pack 与索引
 * - `thumbs`：中图 / 大图 pack 与索引
 * - `original`：原图 pack 与索引
 * - `tmp/<用途>`：下载、分页、动图转换的临时目录
 * - `exports`：作品导出 zip
 *
 * 旧版本散落在 `<数据目录>/cache/pixiv*` 与 `<数据目录>/pixiv.json` 的数据都是
 * 可联网重建的缓存，升级时直接删除，不做迁移。
 */

/**
 * 计算 Pixiv 数据目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<dataDir>/pixiv` 绝对路径
 */
export function pixivDataDir(engineDataDir: string): string {
    return join(engineDataDir, DATA_LAYOUT_DIRS.pixiv)
}

/**
 * 计算图片缓存根目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/cache` 绝对路径
 */
export function pixivCacheDir(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'cache')
}

/**
 * 计算头像/封面 pack 目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/cache/profile` 绝对路径
 */
export function pixivProfileDir(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'profile')
}

/**
 * 计算作品缩略图 pack 目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/cache/thumbs` 绝对路径
 */
export function pixivThumbPackDir(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'thumbs')
}

/**
 * 计算原图 pack 目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/original` 绝对路径
 */
export function pixivOriginalPackDir(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'original')
}

/**
 * 计算 Pixiv 临时目录。
 *
 * @param engineDataDir 引擎数据目录
 * @param name 用途名
 * @returns `<pixiv>/tmp/<用途>` 绝对路径
 */
export function pixivTempDir(engineDataDir: string, name: string): string {
    return join(pixivDataDir(engineDataDir), 'tmp', name)
}

/**
 * 计算作品导出目录。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/exports` 绝对路径
 */
export function pixivExportDir(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'exports')
}

/**
 * 计算凭据文件路径。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/pixiv.json` 绝对路径
 */
export function pixivCredentialsFile(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'pixiv.json')
}

/**
 * 计算 Pixiv 缓存数据库路径。
 *
 * @param engineDataDir 引擎数据目录
 * @returns `<pixiv>/cache.db` 绝对路径
 */
export function pixivCacheDbPath(engineDataDir: string): string {
    return join(pixivDataDir(engineDataDir), 'cache.db')
}
