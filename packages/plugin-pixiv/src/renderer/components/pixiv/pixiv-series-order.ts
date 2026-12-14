/**
 * Pixiv 系列排序。
 *
 * 瀑布流与矩阵几何已收敛到共享资产集合，这里只保留系列页仍需要的排序工具；
 * 文件不再依赖任何布局计算，避免出现第二套瓦片几何。
 */

/**
 * 按系列序号排序作品。
 *
 * 系列页的篇章顺序由 series.order 决定，而不是抓取时间；
 * 没有系列信息（单篇或资料未补全）的作品排在最后，并保持输入顺序稳定。
 *
 * @param works 作品列表
 * @returns 排序后的新数组
 */
export function orderSeriesWorks<T extends { readonly series?: { readonly order: number } | null }>(
    works: readonly T[],
): T[] {
    return works
        .map((work, index) => ({ work, index }))
        .sort((left, right) => {
            const leftOrder = left.work.series?.order
            const rightOrder = right.work.series?.order
            if (leftOrder === undefined && rightOrder === undefined) {
                return left.index - right.index
            }
            if (leftOrder === undefined) {
                return 1
            }
            if (rightOrder === undefined) {
                return -1
            }
            return leftOrder - rightOrder || left.index - right.index
        })
        .map((entry) => entry.work)
}
