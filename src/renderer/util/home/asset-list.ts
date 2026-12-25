import type { AssetSummary } from '../../contracts'

/**
 * 合并一页资产。
 *
 * 追加分页时原地追加到已加载列表末尾（数组已由响应式 ref 代理，push 会触发更新），
 * 避免每页都整数组复制造成 O(N²) 累计开销；首次加载时直接替换列表。
 *
 * @param current 已加载的资产
 * @param items 本页返回的资产
 * @param append 是否为追加分页
 * @returns 合并后的资产列表
 */
export function nextAssetPageItems(
    current: AssetSummary[],
    items: AssetSummary[],
    append: boolean,
): AssetSummary[] {
    if (!append) {
        return items
    }
    for (const item of items) {
        current.push(item)
    }
    return current
}

/**
 * 计算当前筛选条件下的资产总数。
 *
 * 后端给出总数时以它为准；普通翻页保留已知总数，避免总数回跳。
 *
 * @param previous 上一次的资产总数
 * @param pageTotal 本页返回的总数
 * @param itemCount 本页返回的条数
 * @returns 资产总数
 */
export function nextAssetTotal(
    previous: number | null,
    pageTotal: number | null | undefined,
    itemCount: number,
): number {
    if (pageTotal !== null && pageTotal !== undefined) {
        return pageTotal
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
