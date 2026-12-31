import type { AssetSummary } from '../../contracts'

/**
 * 合并一页资产。
 *
 * 追加分页必须返回新数组：宿主用 shallowRef 持有列表，原地 push 不会改变引用，
 * 下游布局 computed 会一直复用旧数组，瀑布流分页后不再追加新瓦片。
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
    return [...current, ...items]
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
