/** 详情列表行高：密度高于卡片但保留缩略图与两行文本的呼吸空间。 */
export const listRowHeight = 48

/** 列表内容顶部留白。 */
const listPadTop = 8

/**
 * 计算详情列表画布高度。
 *
 * @param total 资产总数
 * @param bottomPad 底部留白
 * @returns 画布高度
 */
export function listContentHeight(total: number, bottomPad: number): number {
    return Math.max(0, total) * listRowHeight + listPadTop + Math.max(0, bottomPad)
}

/**
 * 计算某一行距画布顶部的像素。
 *
 * @param index 行下标
 * @returns 行偏移
 */
export function listRowY(index: number): number {
    return listPadTop + Math.max(0, index) * listRowHeight
}

/**
 * 计算需要渲染的行区间。
 *
 * @param input 滚动位置、视口高度、缓冲与总数
 * @returns 起始行（含）与结束行（不含）
 */
export function listVisibleRange(input: {
    scrollTop: number
    viewportHeight: number
    overscan: number
    count: number
}): { start: number; end: number } {
    const start = Math.max(
        0,
        Math.floor((input.scrollTop - listPadTop - input.overscan) / listRowHeight),
    )
    const end = Math.min(
        input.count,
        Math.ceil((input.scrollTop + input.viewportHeight + input.overscan) / listRowHeight),
    )
    return { start, end }
}
