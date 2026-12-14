import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { extendSelectionRange } from '@picturex/renderer/lib/selection-range'

/** Pixiv 列表的选中状态。 */
export interface PixivSelection {
    /** 选中的作品号，顺序即点击顺序 */
    selected: Ref<string[]>
    /** 选中数量 */
    count: ComputedRef<number>
    /** 判断某件作品是否选中 */
    isSelected: (illustId: string) => boolean
    /** 切换选中；shiftKey 为真时从锚点连选 */
    toggleSelect: (item: { illustId: string }, shiftKey?: boolean) => void
    /** 选中当前列表全部 */
    selectAll: () => void
    /** 清空选择 */
    clear: () => void
}

/**
 * 维护 Pixiv 卡片的单选与 Shift 连选。
 *
 * 与相册的 `useAssetSelection` 共用同一份区间算法（`extendSelectionRange`），
 * 区别只在选择键是作品号、状态由面板自己持有。
 *
 * @param items 当前已加载列表
 * @returns 选中状态与操作
 */
export function usePixivSelection(items: () => readonly { illustId: string }[]): PixivSelection {
    const selected = ref<string[]>([])
    const anchorIndex = ref<number | null>(null)

    const count = computed(() => selected.value.length)

    // 列表重载或筛选后，已经不存在的作品号不能继续占着批量操作。
    watch(items, (list) => {
        const valid = new Set(list.map((item) => item.illustId))
        const next = selected.value.filter((id) => valid.has(id))
        if (next.length !== selected.value.length) {
            selected.value = next
        }
    })

    /** 判断某件作品是否选中。 */
    function isSelected(illustId: string): boolean {
        return selected.value.includes(illustId)
    }

    /** 切换选中或连选。 */
    function toggleSelect(item: { illustId: string }, shiftKey = false): void {
        const list = items()
        const index = list.findIndex((entry) => entry.illustId === item.illustId)
        if (shiftKey && anchorIndex.value !== null && index >= 0) {
            const next = extendSelectionRange(
                list.map((entry) => entry.illustId),
                anchorIndex.value,
                index,
                new Set(selected.value),
            )
            selected.value = [...next]
        } else if (isSelected(item.illustId)) {
            selected.value = selected.value.filter((id) => id !== item.illustId)
        } else {
            selected.value = [...selected.value, item.illustId]
        }
        if (index >= 0) {
            anchorIndex.value = index
        }
    }

    /** 选中当前列表全部。 */
    function selectAll(): void {
        selected.value = items().map((item) => item.illustId)
    }

    /** 清空选择。 */
    function clear(): void {
        selected.value = []
        anchorIndex.value = null
    }

    return { selected, count, isSelected, toggleSelect, selectAll, clear }
}
