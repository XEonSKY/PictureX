/**
 * Pixiv 作品网格（grid / list 布局）的固定行高估算。
 *
 * 矩阵图组是方形封面，行高等于卡片宽度；列表布局保留固定行高。
 * 这样窗口化时只需按行距占位，不需要每帧读取真实卡片高度。
 */

/** 作品列表布局的固定行高（px）：56px 缩略图 + 文字区与内边距。 */
export const pixivWorkListRowHeight = 104

/** 作品列表布局的行间距（px）。 */
export const pixivWorkListGap = 8

/** 作品网格布局的预渲染行数。 */
export const pixivWorkGridOverscanRows = 2

/** 瀑布流纵向预渲染缓冲（px）。 */
export const pixivMasonryOverscan = 600

/**
 * 按卡片宽度估算作品网格的行高。
 *
 * 矩阵图组是方形封面、不承载文字，行高等于卡片宽度；宽度非法时按 0 处理。
 *
 * @param tileWidth 卡片宽度（px）
 * @returns 固定行高（px）
 */
export function resolvePixivWorkCardRowHeight(tileWidth: number): number {
    const width = Number.isFinite(tileWidth) ? Math.max(0, tileWidth) : 0
    return Math.ceil(width)
}
