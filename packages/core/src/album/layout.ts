import { join } from 'node:path'

/**
 * 相册数据目录（`.px`）的扁平化布局。
 *
 * `.px` 顶层只允许三类条目：
 * - 索引类 SQLite：`index.db`、`vectors.db`；
 * - 设置 JSON：`album.json`；
 * - 写入锁 `lock`；
 * - 两个目录：`trash/` 与 `backup/`。
 *
 * 其余运行期附属文件（同步状态文件、旧缩略图、导入临时文件、旧库留档）统一收进
 * `backup/` 下的固定子目录，避免顶层散落 `metadata/`、`thumbs/`、`tmp/`。
 */

/** 相册数据目录里的固定目录：回收站。 */
export const ALBUM_TRASH_DIR_NAME = 'trash'

/** 相册数据目录里的固定目录：留档与附属文件。 */
export const ALBUM_BACKUP_DIR_NAME = 'backup'

/** `backup/` 下存放同步状态文件的子目录。 */
const BACKUP_STATE_DIR_NAME = 'state'

/** `backup/` 下存放旧版缩略图包的子目录。 */
const BACKUP_THUMBS_DIR_NAME = 'thumbs'

/** `backup/` 下存放导入临时文件的子目录。 */
const BACKUP_SCRATCH_DIR_NAME = 'tmp'

/** `backup/` 下存放旧库与旧缓存留档的子目录。 */
const BACKUP_LEGACY_DIR_NAME = 'legacy'

/** `backup/` 下存放可写探针目录的子目录。 */
const BACKUP_PROBE_DIR_NAME = 'probe'

/**
 * 计算相册留档根目录。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup` 绝对路径
 */
export function albumBackupDir(dataDir: string): string {
    return join(dataDir, ALBUM_BACKUP_DIR_NAME)
}

/**
 * 计算同步状态目录（序号、压缩租约、日志段与快照）。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup/state` 绝对路径
 */
export function albumStateDir(dataDir: string): string {
    return join(albumBackupDir(dataDir), BACKUP_STATE_DIR_NAME)
}

/**
 * 计算旧版相册携带缩略图的留档目录。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup/thumbs` 绝对路径
 */
export function albumThumbArchiveDir(dataDir: string): string {
    return join(albumBackupDir(dataDir), BACKUP_THUMBS_DIR_NAME)
}

/**
 * 计算导入临时文件目录。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup/tmp` 绝对路径
 */
export function albumScratchDir(dataDir: string): string {
    return join(albumBackupDir(dataDir), BACKUP_SCRATCH_DIR_NAME)
}

/**
 * 计算旧库与旧缓存留档目录。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup/legacy` 绝对路径
 */
export function albumLegacyArchiveDir(dataDir: string): string {
    return join(albumBackupDir(dataDir), BACKUP_LEGACY_DIR_NAME)
}

/**
 * 计算可写探针目录。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup/probe` 绝对路径
 */
export function albumProbeDir(dataDir: string): string {
    return join(albumBackupDir(dataDir), BACKUP_PROBE_DIR_NAME)
}
