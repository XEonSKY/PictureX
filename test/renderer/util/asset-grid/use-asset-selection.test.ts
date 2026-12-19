import { describe, expect, it } from 'vitest'
import { nextTick, ref } from 'vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useAssetSelection } from '../../../../src/renderer/util/asset-grid/use-asset-selection.ts'

/**
 * 构造一个只带选择所需字段的资产摘要。
 *
 * @param id 资产 ID
 * @param seq 资产序号
 * @returns 资产摘要
 */
function asset(id: string, seq: number): AssetSummary {
    return { id, seq, albumId: 'a1', filename: id, favorite: false } as AssetSummary
}

/**
 * 构造一次点击事件。
 *
 * @param shift 是否按住 Shift
 * @returns 鼠标事件
 */
function click(shift = false): MouseEvent {
    return { shiftKey: shift } as MouseEvent
}

describe('useAssetSelection', () => {
    it('受控模式下把结果交给宿主，不保存内部状态', () => {
        const selectedIds = ref<string[]>([])
        const emitted: string[][] = []
        const selection = useAssetSelection({
            items: () => [asset('x', 1), asset('y', 2)],
            selectedIds: () => selectedIds.value,
            onSelectionChange: (ids) => {
                emitted.push(ids)
                selectedIds.value = ids
            },
        })
        selection.toggleSelect(1, 'y', click())
        expect(emitted).toEqual([['y']])
        expect(selection.isSelected('y')).toBe(true)
    })

    it('受控模式不因列表变化丢弃已选项（收藏页跨分页）', async () => {
        const items = ref<AssetSummary[]>([asset('x', 1), asset('y', 2)])
        const selection = useAssetSelection({
            items: () => items.value,
            selectedIds: () => ['y'],
            onSelectionChange: () => {},
        })
        items.value = [asset('x', 1)]
        await nextTick()
        expect(selection.isSelected('y')).toBe(true)
    })

    it('非受控模式清掉列表里已消失的项', async () => {
        const items = ref<AssetSummary[]>([asset('x', 1), asset('y', 2)])
        const emitted: string[][] = []
        const selection = useAssetSelection({
            items: () => items.value,
            onSelectionChange: (ids) => emitted.push(ids),
        })
        selection.toggleSelect(0, 'x', click())
        selection.toggleSelect(1, 'y', click())
        items.value = [asset('y', 2)]
        await nextTick()
        expect(selection.isSelected('x')).toBe(false)
        expect(selection.isSelected('y')).toBe(true)
        expect(emitted.at(-1)).toEqual(['y'])
    })

    it('Shift 在锚点与当前项之间连选', () => {
        const selectedIds = ref<string[]>([])
        const selection = useAssetSelection({
            items: () => [asset('a', 1), asset('b', 2), asset('c', 3)],
            selectedIds: () => selectedIds.value,
            onSelectionChange: (ids) => {
                selectedIds.value = ids
            },
        })
        selection.toggleSelect(0, 'a', click())
        selection.toggleSelect(2, 'c', click(true))
        expect(new Set(selectedIds.value)).toEqual(new Set(['a', 'b', 'c']))
    })
})
