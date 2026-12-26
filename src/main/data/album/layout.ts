import { join } from 'node:path'

/** 相册数据目录里的留档根目录名。 */
const ALBUM_BACKUP_DIR_NAME = 'backup'

/** `backup/` 下存放导入临时文件的子目录。 */
const BACKUP_SCRATCH_DIR_NAME = 'tmp'

/**
 * 计算相册留档根目录。
 *
 * @param dataDir 相册数据目录
 * @returns `<dataDir>/backup` 绝对路径
 */
function albumBackupDir(dataDir: string): string {
    return join(dataDir, ALBUM_BACKUP_DIR_NAME)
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
