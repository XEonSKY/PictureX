/** 查看器对比模式：关闭、并排、叠加。 */
export type ViewerCompareMode = 'off' | 'side-by-side' | 'overlay'

/**
 * 找出可与当前项对比的相邻索引。
 *
 * 优先向后找，其次向前找；跳过视频等不可对比的项，最多扫描整段列表。
 * 调用方据此保证对比只在同一作品分P或相邻队列项之间发生。
 *
 * @param current 当前项下标
 * @param count 列表长度
 * @param isEligible 判断某项是否可参与对比
 * @returns 可对比的相邻下标；没有时返回 null
 */
export function compareNeighborIndex(
    current: number,
    count: number,
    isEligible: (index: number) => boolean,
): number | null {
    if (count <= 0 || current < 0 || current >= count) {
        return null
    }
    for (const offset of [1, -1]) {
        let index = current + offset
        while (index >= 0 && index < count) {
            if (isEligible(index)) {
                return index
            }
            index += offset
        }
    }
    return null
}
