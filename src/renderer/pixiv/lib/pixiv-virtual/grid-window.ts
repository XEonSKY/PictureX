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

/** 作者网格：沿用 minmax(200px, 1fr) 的列语义，行高容纳头像、昵称与统计两行文字。 */
export const pixivAuthorGridMetrics: PixivFixedGridMetrics = Object.freeze({
    minColumnWidth: 200,
    rowHeight: 164,
    gap: 12,
    overscanRows: 2,
})

/** 标签网格：沿用 minmax(176px, 1fr) 的列语义，行高容纳固定高度封面与两行文字。 */
export const pixivTagGridMetrics: PixivFixedGridMetrics = Object.freeze({
    minColumnWidth: 176,
    rowHeight: 176,
    gap: 12,
    overscanRows: 2,
})

/**
 * 关注/粉丝/历史列表：单列行式网格。
 *
 * 行高按 40px 头像加 8px 上下内边距取 56，行间距沿用列表原有的 4；
 * 列数由调用方固定为 1，因此这里的 minColumnWidth 只作为几何缺省值。
 */
export const pixivMeListGridMetrics: PixivFixedGridMetrics = Object.freeze({
    minColumnWidth: 180,
    rowHeight: 56,
    gap: 4,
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

/** 分页式固定行高网格的窗口输入：已加载窗口只是完整列表中的一段。 */
export interface PixivPagedGridWindowInput {
    /** 相对网格顶部的滚动偏移（px） */
    readonly scrollTop: number
    /** 滚动容器可视区高度（px） */
    readonly viewportHeight: number
    /** 已加载条目数 */
    readonly count: number
    /** 完整列表总数 */
    readonly total: number
    /** 已加载窗口在完整列表中的起点 */
    readonly startIndex: number
    /** 列数 */
    readonly columns: number
    /** 固定行高（px） */
    readonly rowHeight: number
    /** 行间距（px） */
    readonly gap: number
    /** 视口上下各预渲染的行数 */
    readonly overscanRows: number
}

/** 分页式固定行高网格的窗口结果。 */
export interface PixivPagedGridWindow {
    /** 已加载窗口的起始虚拟行 */
    readonly startRow: number
    /** 已加载窗口的结束虚拟行（不含） */
    readonly endRow: number
    /** 相对已加载数组的渲染起点，恒为 0 */
    readonly startIndex: number
    /** 相对已加载数组的渲染终点（不含），等于已加载条数 */
    readonly endIndex: number
    /** 可见区起始条目在完整列表中的下标 */
    readonly visibleStartIndex: number
    /** 可见区结束条目在完整列表中的下标（不含） */
    readonly visibleEndIndex: number
    /** 顶部未加载行的占位高度（px） */
    readonly paddingTop: number
    /** 底部未加载行的占位高度（px） */
    readonly paddingBottom: number
    /** 完整列表的总行数 */
    readonly totalRows: number
    /** 完整列表的内容高度（px） */
    readonly contentHeight: number
}

/** 分页式固定网格的窗口请求输入。 */
export interface PixivFixedGridSeekInput {
    /** 可见区起始条目（完整列表下标） */
    readonly visibleStartIndex: number
    /** 可见区结束条目（完整列表下标，不含） */
    readonly visibleEndIndex: number
    /** 已加载窗口在完整列表中的起点 */
    readonly startIndex: number
    /** 已加载条目数 */
    readonly count: number
    /** 完整列表总数 */
    readonly total: number
}

/** 分页式固定网格的窗口请求结果。 */
export interface PixivFixedGridSeekTarget {
    /** 需要替换窗口的目标起点（完整列表下标） */
    readonly targetIndex: number
    /** 目标紧贴当前窗口末尾时，可沿用游标追加而不是按 offset 替换 */
    readonly adjacent: boolean
}

/**
 * 计算分页式固定行高网格的占位窗口。
 *
 * 虚拟高度按 max(count, total) 展开：已加载窗口按 startIndex 落在完整列表中，
 * 窗口前后未加载的行用上下内边距占位，因此滚动条长度始终对应完整总数。
 * 加载新页时 startIndex 与 count 同时变化，但内容高度只由 total 决定，
 * 不会出现加载完成后的滑块回缩。
 *
 * @param input 滚动位置、已加载条数、完整总数、窗口起点与几何参数
 * @returns 已加载窗口的行区间、可见条目区间与上下占位高度
 */
export function resolvePixivPagedGridWindow(
    input: PixivPagedGridWindowInput,
): PixivPagedGridWindow {
    const columns = Math.max(1, Math.floor(Number.isFinite(input.columns) ? input.columns : 1))
    const rowHeight = Math.max(0, Number.isFinite(input.rowHeight) ? input.rowHeight : 0)
    const gap = Math.max(0, Number.isFinite(input.gap) ? input.gap : 0)
    const stride = Math.max(1, rowHeight + gap)
    const count = Math.max(0, Math.floor(Number.isFinite(input.count) ? input.count : 0))
    const total = Math.max(
        count,
        Number.isFinite(input.total) ? Math.max(0, Math.floor(input.total)) : 0,
    )
    const totalRows = Math.ceil(total / columns)
    const contentHeight = totalRows > 0 ? totalRows * stride - gap : 0
    const maxWindowStart = Math.max(0, total - count)
    const startIndex = Math.min(
        maxWindowStart,
        Math.max(0, Number.isFinite(input.startIndex) ? Math.floor(input.startIndex) : 0),
    )
    const windowEnd = Math.min(total, startIndex + count)
    const startRow = Math.floor(startIndex / columns)
    const endRow = Math.ceil(windowEnd / columns)
    const overscanRows = Math.max(
        0,
        Math.floor(Number.isFinite(input.overscanRows) ? input.overscanRows : 0),
    )
    const viewportHeight = Number.isFinite(input.viewportHeight)
        ? Math.max(0, input.viewportHeight)
        : 0
    const scrollTop = Number.isFinite(input.scrollTop) ? Math.max(0, input.scrollTop) : 0
    const overscan = overscanRows * stride
    const visibleStartRow = Math.min(
        totalRows,
        Math.max(0, Math.floor((scrollTop - overscan) / stride)),
    )
    const visibleEndRow = Math.min(
        totalRows,
        Math.max(visibleStartRow, Math.ceil((scrollTop + viewportHeight + overscan) / stride)),
    )
    const visibleStartIndex = Math.min(total, visibleStartRow * columns)
    const visibleEndIndex = Math.min(total, visibleEndRow * columns)
    const paddingTop = Math.min(contentHeight, startRow * stride)
    const renderedHeight = endRow > startRow ? (endRow - startRow) * stride - gap : 0
    const paddingBottom = Math.max(0, contentHeight - paddingTop - renderedHeight)
    return {
        startRow,
        endRow,
        startIndex: 0,
        endIndex: count,
        visibleStartIndex,
        visibleEndIndex,
        paddingTop,
        paddingBottom,
        totalRows,
        contentHeight,
    }
}

/**
 * 判断可见区是否落在已加载窗口之外，并给出需要请求的窗口起点。
 *
 * 可见区与窗口末尾重叠时返回 adjacent，页面可继续用游标追加；
 * 距离更远（拖动滚动条跳转）时返回目标下标，页面按 offset 替换窗口。
 *
 * @param input 可见区、已加载窗口与完整总数
 * @returns 需要请求的窗口；可见区完全在窗口内时返回 null
 */
export function resolvePixivFixedGridSeekTarget(
    input: PixivFixedGridSeekInput,
): PixivFixedGridSeekTarget | null {
    const total = Math.max(0, Number.isFinite(input.total) ? Math.floor(input.total) : 0)
    const count = Math.min(
        total,
        Math.max(0, Number.isFinite(input.count) ? Math.floor(input.count) : 0),
    )
    if (total === 0 || count === 0) {
        return null
    }
    const startIndex = Math.min(
        Math.max(0, total - count),
        Math.max(0, Number.isFinite(input.startIndex) ? Math.floor(input.startIndex) : 0),
    )
    const windowEnd = startIndex + count
    if (startIndex === 0 && count >= total) {
        return null
    }
    const visibleStartIndex = Math.min(
        total - 1,
        Math.max(
            0,
            Number.isFinite(input.visibleStartIndex) ? Math.floor(input.visibleStartIndex) : 0,
        ),
    )
    const visibleEndIndex = Math.min(
        total,
        Math.max(
            visibleStartIndex,
            Math.ceil(Number.isFinite(input.visibleEndIndex) ? input.visibleEndIndex : 0),
        ),
    )
    if (visibleStartIndex >= startIndex && visibleEndIndex <= windowEnd) {
        return null
    }
    if (visibleStartIndex < startIndex) {
        return { targetIndex: visibleStartIndex, adjacent: false }
    }
    if (visibleStartIndex <= windowEnd) {
        return { targetIndex: windowEnd, adjacent: true }
    }
    return { targetIndex: visibleStartIndex, adjacent: false }
}
