import { describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useLibraryBatch } from '../../../../src/renderer/util/home/use-library-batch.ts'

vi.mock('../../../../src/renderer/util/engine.ts', () => ({
    batchAssets: vi.fn(),
}))
vi.mock('../../../../src/renderer/util/notify.ts', () => ({
    notifySuccess: vi.fn(),
    notifyError: vi.fn(),
}))

/** 构造测试资产。 */
function asset(albumId: string, seq: number): AssetSummary {
    return { id: albumId + '-' + String(seq), albumId, seq, favorite: false } as AssetSummary
}

describe('useLibraryBatch', () => {
    it('选择集自动进入多选，并按相册汇总选中项', () => {
        const items = ref([asset('A', 1), asset('A', 2), asset('B', 1)])
        const mergedItems = computed(() => items.value)
        const reload = vi.fn(async () => {})
        const batch = useLibraryBatch({ items, mergedItems, reload })

        expect(batch.selectMode.value).toBe(false)
        batch.onSelectionChange(['A-1', 'A-2'])
        expect(batch.selectMode.value).toBe(true)
        expect(batch.selectedCount.value).toBe(2)
        expect(batch.crossAlbum.value).toBe(false)
        expect(batch.singleAlbumId.value).toBe('A')
        expect(batch.singleAlbumSeqs.value).toEqual([1, 2])

        batch.onSelectionChange(['A-1', 'B-1'])
        expect(batch.crossAlbum.value).toBe(true)
        expect(batch.singleAlbumId.value).toBe('')
        expect(batch.singleAlbumSeqs.value).toEqual([])
    })

    it('全选使用合并后的代表资产；清空复位全部弹窗与错误', () => {
        const items = ref([asset('A', 1), asset('A', 2)])
        const mergedItems = computed(() => items.value.slice(0, 1))
        const batch = useLibraryBatch({ items, mergedItems, reload: vi.fn(async () => {}) })
        batch.onSelectAll()
        expect(batch.selectedIds.value).toEqual(['A-1'])
        batch.openBatchTag('remove')
        expect(batch.batchTagOpen.value).toBe(true)
        expect(batch.batchTagMode.value).toBe('remove')
        batch.batchError.value = '失败'
        batch.clearSelection()
        expect(batch.selectedIds.value).toEqual([])
        expect(batch.batchTagOpen.value).toBe(false)
        expect(batch.batchRenameOpen.value).toBe(false)
        expect(batch.batchError.value).toBeNull()
    })

    it('批量标签收尾会刷新列表、清空选择并提示结果', async () => {
        const notify = await import('../../../../src/renderer/util/notify.ts')
        const items = ref([asset('A', 1)])
        const mergedItems = computed(() => items.value)
        const reload = vi.fn(async () => {})
        const batch = useLibraryBatch({ items, mergedItems, reload })
        batch.onSelectionChange(['A-1'])
        batch.openBatchTag('add')
        await batch.onBatchTagged(1)
        expect(reload).toHaveBeenCalledTimes(1)
        expect(batch.selectedIds.value).toEqual([])
        expect(batch.batchTagOpen.value).toBe(false)
        expect(notify.notifySuccess).toHaveBeenCalledTimes(1)
    })
})
