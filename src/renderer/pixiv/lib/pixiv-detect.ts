/**
 * Pixiv 文件名识别。
 *
 * 只做本地判定，不访问网络：Pixiv 下载器把作品编号写进文件名，
 * 常见形式是 `12345678_p0.jpg`，也允许纯编号的 `12345678.jpg`。
 *
 * 规则与引擎共用 `src/shared` 的实现，避免"能同步但不显示徽标"。
 */
import { extractPixivIllustId, pixivIllustPageUrl } from '../../contracts/pixiv-filename'

/**
 * 从文件名提取 Pixiv 插画编号。
 *
 * @param filename 资产文件名
 * @returns 作品编号；不是 Pixiv 命名时返回 null
 */
export function extractIllustId(filename: string): string | null {
    return extractPixivIllustId(filename)
}

/**
 * 构造作品页地址。
 *
 * @param illustId 作品编号
 * @returns 作品页链接
 */
export function illustPageUrl(illustId: string): string {
    return pixivIllustPageUrl(illustId)
}

/**
 * 判断资产是否看起来来自 Pixiv。
 *
 * @param filename 资产文件名
 * @returns 是否匹配 Pixiv 命名
 */
export function isPixivFilename(filename: string): boolean {
    return extractIllustId(filename) !== null
}
