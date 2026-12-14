/**
 * 在锚点与目标下标之间连选。
 *
 * 两个方向都取闭区间；越界下标被忽略，已有选中项保持不变（只加不减）。
 *
 * @param ids 当前列表的条目 ID，按显示顺序
 * @param anchorIndex 上次点击的位置；没有锚点时由调用方退回单选
 * @param index 本次点击的位置
 * @param selected 当前选中集合
 * @returns 追加区间后的新集合
 */
export function extendSelectionRange(
    ids: readonly string[],
    anchorIndex: number,
    index: number,
    selected: ReadonlySet<string>,
): Set<string> {
    const start = Math.min(anchorIndex, index)
    const end = Math.max(anchorIndex, index)
    const next = new Set(selected)
    for (let cursor = start; cursor <= end; cursor += 1) {
        const id = ids[cursor]
        if (id !== undefined) {
            next.add(id)
        }
    }
    return next
}
