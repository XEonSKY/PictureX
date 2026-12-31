import { join } from 'node:path'

/**
 * 导入临时文件的隐藏前缀。
 *
 * 临时文件直接落在相册根目录（与最终目标同卷同目录，改名不复制数据）；
 * 以点开头让目录扫描与自动监听跳过尚未落定的半成品。
 */
const IMPORT_TEMP_PREFIX = '.px-import-'

/**
 * 计算导入临时文件在相册根目录里的路径。
 *
 * @param mediaRoot 相册媒体根绝对路径
 * @param token 随机文件名标识
 * @param ext 扩展名，不含点
 * @returns `<mediaRoot>/.px-import-<token>.<ext>` 绝对路径
 */
export function albumImportTempPath(mediaRoot: string, token: string, ext: string): string {
    return join(mediaRoot, `${IMPORT_TEMP_PREFIX}${token}.${ext}`)
}
