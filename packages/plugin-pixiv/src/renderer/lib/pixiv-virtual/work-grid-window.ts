/**
 * Pixiv 作品网格（grid / list 布局）的固定行高估算。
 *
 * 卡片宽度随容器变化，行高按「封面 3:4 + 文字区」换算成固定值；
 * 这样窗口化时只需按行距占位，不需要每帧读取真实卡片高度。
 */

/** 封面宽高比 3:4 对应的纵向占比。 */
const workCoverRatio = 4 / 3

/** 卡片文字区预留高度（px）：两行标题、作者、进度与标签。 */
const workCardBodyHeight = 112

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
 * 封面固定 3:4，文字区按最坏情况预留固定高度；宽度非法时按 0 处理。
 *
 * @param tileWidth 卡片宽度（px）
 * @returns 固定行高（px）
 */
export function resolvePixivWorkCardRowHeight(tileWidth: number): number {
    const width = Number.isFinite(tileWidth) ? Math.max(0, tileWidth) : 0
    return Math.ceil(width * workCoverRatio + workCardBodyHeight)
}
