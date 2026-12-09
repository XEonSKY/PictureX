import type { AssetSummary } from '@picturex/contracts'

/**
 * 合并一页资产。
 *
 * 追加分页时拼在已加载列表之后；首次加载或语义检索一次返回完整结果时替换列表。
 *
 * @param current 已加载的资产
 * @param items 本页返回的资产
 * @param append 是否为追加分页
 * @param semantic 是否为语义检索（语义检索不翻页）
 * @returns 合并后的资产列表
 */
export function nextAssetPageItems(
    current: AssetSummary[],
    items: AssetSummary[],
    append: boolean,
    semantic: boolean,
): AssetSummary[] {
    return append && !semantic ? [...current, ...items] : items
}

/**
 * 计算当前筛选条件下的资产总数。
 *
 * 后端给出总数时以它为准；语义检索按本次返回条数；普通翻页保留已知总数，避免总数回跳。
 *
 * @param previous 上一次的资产总数
 * @param pageTotal 本页返回的总数
 * @param itemCount 本页返回的条数
 * @param semantic 是否为语义检索
 * @returns 资产总数
 */
export function nextAssetTotal(
    previous: number | null,
    pageTotal: number | null | undefined,
    itemCount: number,
    semantic: boolean,
): number {
    if (pageTotal !== null && pageTotal !== undefined) {
        return pageTotal
    }
    if (semantic) {
        return itemCount
    }
    return previous ?? itemCount
}

/**
 * 切换一个标签筛选：已选则移除，未选则追加，保留其余标签的顺序。
 *
 * @param tagIds 当前选中的标签 ID
 * @param tagId 要切换的标签 ID
 * @returns 新的标签 ID 列表
 */
export function toggleTagId(tagIds: string[], tagId: string): string[] {
    return tagIds.includes(tagId) ? tagIds.filter((id) => id !== tagId) : [...tagIds, tagId]
}

/**
 * 把网格上报的资产 ID 换算成当前列表内的序号。
 *
 * 网格以资产 ID 作为选择键；收藏页与回收站的条目来源不同，必须按当前页签取候选列表。
 *
 * @param candidates 当前页签列表
 * @param ids 选中的资产 ID
 * @returns 命中资产的序号列表
 */
export function selectionSeqs(candidates: AssetSummary[], ids: string[]): number[] {
    const wanted = new Set(ids)
    return candidates.filter((item) => wanted.has(item.id)).map((item) => item.seq)
}
