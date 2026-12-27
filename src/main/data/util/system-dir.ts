/**
 * 解析宿主用户配置目录（Electron userData）。
 *
 * 主进程启动时把 `PX_CONFIG_DIR` 指向 userData；引擎独立运行或测试未注入时退回引擎数据目录。
 *
 * @param dataDir 引擎数据目录
 * @returns 用户配置目录绝对路径
 */
export function userDataDir(dataDir: string): string {
    const configured = process.env['PX_CONFIG_DIR']
    return configured !== undefined && configured.length > 0 ? configured : dataDir
}

/**
 * 解析普通相册默认根目录：系统图片目录下的 `PictureX`。
 *
 * 主进程注入 `PX_PICTURES_DIR`；独立引擎/测试未注入时退回数据目录下 `albums`。
 *
 * @param dataDir 引擎数据目录
 * @returns 普通相册默认根目录绝对路径
 */
export function defaultAlbumRoot(dataDir: string): string {
    const pictures = process.env['PX_PICTURES_DIR']
    return pictures !== undefined && pictures.length > 0
        ? join(pictures, 'PictureX')
        : join(dataDir, 'albums')
}
import { join } from 'node:path'
