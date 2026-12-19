import { existsSync } from 'node:fs'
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

/** 旧布局探测结果缓存：相册列表逐册查询状态时避免反复同步 existsSync。 */
const legacyProbeCache = new Map<string, { hit: boolean; at: number }>()
/** 旧布局探测缓存有效期（毫秒）。 */
const legacyProbeTtlMs = 60_000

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

/**
 * 只读探测一个 `.px` 目录是否为 0.1.0 旧布局。
 *
 * 0.2.0 起放弃自动迁移（D4）：打开旧包时仅做只读特征探测，命中即把相册标记为离线并提示
 * 「需先用 0.2.0 升级」，绝不写盘、不删除、不改写 `album.json`。判定特征为顶层出现 0.1.0 专有
 * 条目：旧索引库 `album.db`、旧同步库 `sync.db`、`metadata/` 目录，或顶层散落的
 * `state/`、`thumbs/`、`tmp/`、旧向量目录 `vectors/`（0.2.0 这些都在 `backup/` 之下）。
 * 任一命中即认定为旧布局。
 *
 * @param pxDir 相册数据目录（普通相册为 `<相册根>/.px`）
 * @returns 命中 0.1.0 特征时返回 true
 */
export function detectLegacyAlbumPackage(pxDir: string): boolean {
    if (pxDir.length === 0) {
        return false
    }
    const cached = legacyProbeCache.get(pxDir)
    const now = Date.now()
    if (cached && now - cached.at < legacyProbeTtlMs) {
        return cached.hit
    }
    const hit =
        existsSync(join(pxDir, 'album.db')) ||
        existsSync(join(pxDir, 'sync.db')) ||
        existsSync(join(pxDir, 'metadata')) ||
        existsSync(join(pxDir, 'state')) ||
        existsSync(join(pxDir, 'thumbs')) ||
        existsSync(join(pxDir, 'tmp')) ||
        existsSync(join(pxDir, 'vectors'))
    // 相册列表每次请求都要展示状态：短 TTL 缓存避免 100 册 × 7 次同步 existsSync。
    legacyProbeCache.set(pxDir, { hit, at: now })
    return hit
}
