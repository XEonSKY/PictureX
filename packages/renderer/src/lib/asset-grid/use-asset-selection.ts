import type { ComputedRef } from 'vue'
import { computed, ref, watch } from 'vue'
import type { AssetSummary } from '@picturex/contracts'
import { extendSelectionRange } from '../selection-range'

/** 选择逻辑的输入。 */
export interface AssetSelectionOptions {
    /** 当前资产列表 */
    items: () => AssetSummary[]
    /**
     * 受控选中集合（资产 ID）。
     *
     * 传入后选择集由宿主持有：切换视图、清空选择都不会丢状态；
     * 省略时退回组件内部状态，只适合独立使用的小型列表。
     */
    selectedIds?: () => string[] | undefined
    /** 选中集合变化回调，键为资产 ID */
    onSelectionChange: (ids: string[]) => void
}

/** 选择逻辑状态。 */
export interface AssetSelectionState {
    /** 判断指定资产是否被选中 */
    isSelected: (id: string) => boolean
    /** 当前选中的资产 ID 集合（响应式只读） */
    selected: ComputedRef<ReadonlySet<string>>
    /** 切换一个瓦片的选中状态 */
    toggleSelect: (index: number, id: string, event: { shiftKey: boolean }) => void
    /** 选中给定的全部资产 */
    selectAll: (ids: string[]) => void
    /** 直接替换选中集合（框选、键盘单选使用） */
    setSelection: (ids: string[]) => void
}

/**
 * 维护瓦片的单选与 Shift 连选。
 *
 * 选择键是资产 ID 而不是序号：图库（全局列表）里不同相册的序号会重复，
 * 用序号做键会让同序号的不同资产被一起勾选。
 *
 * 受控模式下不按当前列表裁剪选择：收藏页等列表只是筛选结果，
 * 直接裁掉会静默丢弃用户已经勾选的项。
 *
 * @param options 资产列表、受控选择集与变化回调
 * @returns 选择状态
 */
export function useAssetSelection(options: AssetSelectionOptions): AssetSelectionState {
    const inner = ref<Set<string>>(new Set())
    const controlled = options.selectedIds !== undefined
    const anchorIndex = ref<number | null>(null)

    const selected = computed<ReadonlySet<string>>(() =>
        controlled ? new Set(options.selectedIds?.() ?? []) : inner.value,
    )

    watch(
        () => options.items(),
        (items) => {
            if (controlled) {
                return
            }
            const valid = new Set(items.map((item) => item.id))
            const next = new Set([...inner.value].filter((id) => valid.has(id)))
            if (next.size !== inner.value.size) {
                inner.value = next
                // 非受控模式下列表裁剪也要通知宿主，否则批量条会保留已经不存在的项。
                options.onSelectionChange([...next])
            }
        },
    )

    /**
     * 判断指定资产是否被选中。
     *
     * @param id 资产 ID
     * @returns 是否选中
     */
    function isSelected(id: string): boolean {
        return selected.value.has(id)
    }

    /**
     * 提交新的选择集。
     *
     * @param next 新的选中集合
     * @returns 无
     */
    function commit(next: Set<string>): void {
        if (!controlled) {
            inner.value = next
        }
        options.onSelectionChange([...next])
    }

    /**
     * 切换选中状态；按住 Shift 时在锚点与当前瓦片之间连选。
     *
     * @param index 瓦片下标
     * @param id 资产 ID
     * @param event 鼠标事件
     * @returns 无
     */
    function toggleSelect(index: number, id: string, event: { shiftKey: boolean }): void {
        if (event.shiftKey && anchorIndex.value !== null) {
            commit(
                extendSelectionRange(
                    options.items().map((item) => item.id),
                    anchorIndex.value,
                    index,
                    selected.value,
                ),
            )
        } else {
            const next = new Set(selected.value)
            if (next.has(id)) {
                next.delete(id)
            } else {
                next.add(id)
            }
            commit(next)
        }
        anchorIndex.value = index
    }

    /**
     * 选中给定的全部资产。
     *
     * @param ids 资产 ID 列表
     * @returns 无
     */
    function selectAll(ids: string[]): void {
        commit(new Set(ids))
    }

    /**
     * 直接用给定集合替换当前选择。
     *
     * @param ids 新的选中资产 ID
     * @returns 无
     */
    function setSelection(ids: string[]): void {
        commit(new Set(ids))
    }

    return { isSelected, selected, toggleSelect, selectAll, setSelection }
}
