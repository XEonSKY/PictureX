/**
 * Pixiv 固定行高网格的窗口几何。
 *
 * 作者页与标签页的网格列数由容器宽度决定、行高固定，滚动时只需要渲染可见行
 * （外加少量 overscan），其余行用上下内边距占位。纯函数不依赖 DOM，便于测试。
 */

/** 固定行高网格的几何参数。 */
export interface PixivFixedGridMetrics {
    /** 最小列宽（px），与 CSS 的 minmax() 下限一致 */
    readonly minColumnWidth: number
    /** 固定行高（px） */
    readonly rowHeight: number
    /** 行与列的间距（px） */
    readonly gap: number
    /** 视口上下各预渲染的行数 */
    readonly overscanRows: number
}

/** 作者网格：沿用 minmax(180px, 1fr) 的列语义，行高容纳头像与三行文字。 */
export const pixivAuthorGridMetrics: PixivFixedGridMetrics = Object.freeze({
    minColumnWidth: 180,
    rowHeight: 224,
    gap: 12,
    overscanRows: 2,
})

/** 标签网格：沿用 minmax(160px, 1fr) 的列语义，行高容纳 16:10 封面与三行文字。 */
export const pixivTagGridMetrics: PixivFixedGridMetrics = Object.freeze({
    minColumnWidth: 160,
    rowHeight: 232,
    gap: 12,
    overscanRows: 2,
})

/** 固定行高网格的可见窗口输入。 */
export interface PixivFixedGridWindowInput {
    /** 相对网格顶部的滚动偏移（px） */
    readonly scrollTop: number
    /** 滚动容器可视区高度（px） */
    readonly viewportHeight: number
    /** 网格中的条目总数 */
    readonly count: number
    /** 列数 */
    readonly columns: number
    /** 固定行高（px） */
    readonly rowHeight: number
    /** 行间距（px） */
    readonly gap: number
    /** 视口上下各预渲染的行数 */
    readonly overscanRows: number
}

/** 固定行高网格的可见窗口结果。 */
export interface PixivFixedGridWindow {
    /** 需要渲染的起始行（含） */
    readonly startRow: number
    /** 需要渲染的结束行（不含） */
    readonly endRow: number
    /** 需要渲染的起始条目下标（含） */
    readonly startIndex: number
    /** 需要渲染的结束条目下标（不含） */
    readonly endIndex: number
    /** 网格顶部占位高度（px） */
    readonly paddingTop: number
    /** 网格底部占位高度（px） */
    readonly paddingBottom: number
    /** 总行数 */
    readonly totalRows: number
    /** 网格完整内容高度（px） */
    readonly contentHeight: number
}

/**
 * 按容器宽度计算列数。
 *
 * 公式与 CSS `repeat(auto-fill, minmax(minColumnWidth, 1fr))` 一致：
 * 先扣掉列间距再整除「最小列宽 + 间距」，因此两套实现得到相同列数。
 *
 * @param containerWidth 网格容器可用宽度（px）
 * @param metrics 网格几何参数
 * @returns 列数，至少为 1
 */
export function resolvePixivFixedGridColumns(
    containerWidth: number,
    metrics: Pick<PixivFixedGridMetrics, 'minColumnWidth' | 'gap'>,
): number {
    const width = Number.isFinite(containerWidth) ? Math.max(0, containerWidth) : 0
    const gap = Math.max(0, Number.isFinite(metrics.gap) ? metrics.gap : 0)
    const minColumnWidth = Math.max(
        1,
        Number.isFinite(metrics.minColumnWidth) ? metrics.minColumnWidth : 1,
    )
    return Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)))
}

/**
 * 计算固定行高网格的可见行区间与上下占位高度。
 *
 * 窗口只读滚动位置，不改写 scrollTop；追加数据时行距与已有行位置不变，
 * 因此新页只会在底部生长，滚动位置保持稳定。
 *
 * @param input 滚动位置、视口高度、条目总数与几何参数
 * @returns 可见行区间、条目区间、上下占位高度与完整内容高度
 */
export function resolvePixivFixedGridWindow(
    input: PixivFixedGridWindowInput,
): PixivFixedGridWindow {
    const columns = Math.max(1, Math.floor(input.columns))
    const rowHeight = Math.max(0, Number.isFinite(input.rowHeight) ? input.rowHeight : 0)
    const gap = Math.max(0, Number.isFinite(input.gap) ? input.gap : 0)
    const stride = Math.max(1, rowHeight + gap)
    const count = Math.max(0, Math.floor(input.count))
    const totalRows = Math.ceil(count / columns)
    const overscanRows = Math.max(
        0,
        Math.floor(Number.isFinite(input.overscanRows) ? input.overscanRows : 0),
    )
    const viewportHeight = Number.isFinite(input.viewportHeight)
        ? Math.max(0, input.viewportHeight)
        : 0
    const scrollTop = Number.isFinite(input.scrollTop) ? Math.max(0, input.scrollTop) : 0
    const overscan = overscanRows * stride
    const startRow = Math.min(totalRows, Math.max(0, Math.floor((scrollTop - overscan) / stride)))
    const endRow = Math.min(
        totalRows,
        Math.max(startRow, Math.ceil((scrollTop + viewportHeight + overscan) / stride)),
    )
    const startIndex = Math.min(count, startRow * columns)
    const endIndex = Math.min(count, endRow * columns)
    return {
        startRow,
        endRow,
        startIndex,
        endIndex,
        paddingTop: startRow * stride,
        paddingBottom: (totalRows - endRow) * stride,
        totalRows,
        contentHeight: totalRows > 0 ? totalRows * stride - gap : 0,
    }
}
