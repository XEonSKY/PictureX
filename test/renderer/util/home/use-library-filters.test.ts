import { describe, expect, it, vi } from 'vitest'
import { useLibraryFilters } from '../../../../src/renderer/util/home/use-library-filters.ts'

describe('图库筛选状态', () => {
    it('关键词、仅收藏与标签可叠加并归一化', () => {
        const filters = useLibraryFilters({ onChange: vi.fn() })
        filters.search.value = '海边'
        filters.favoriteOnly.value = true
        filters.filterByTag('tag-1', '风景')

        expect(filters.filter.value).toMatchObject({
            search: '海边',
            favorite: true,
            tagIds: ['tag-1'],
        })
        expect(filters.tagNames.value).toEqual({ 'tag-1': '风景' })
        filters.dispose()
    })

    it('再次点击同一标签即移除', () => {
        const filters = useLibraryFilters({ onChange: vi.fn() })
        filters.filterByTag('tag-1', '风景')
        filters.filterByTag('tag-1', '风景')

        expect(filters.tagIds.value).toEqual([])
        filters.dispose()
    })

    it('清除标签筛选保留关键词与仅收藏', () => {
        const filters = useLibraryFilters({ onChange: vi.fn() })
        filters.search.value = '海边'
        filters.favoriteOnly.value = true
        filters.filterByTag('tag-1', '风景')
        filters.clearTagFilter()

        expect(filters.tagIds.value).toEqual([])
        expect(filters.search.value).toBe('海边')
        expect(filters.favoriteOnly.value).toBe(true)
        filters.dispose()
    })

    it('移除单个标签不影响其它标签', () => {
        const filters = useLibraryFilters({ onChange: vi.fn() })
        filters.filterByTag('tag-1', '风景')
        filters.filterByTag('tag-2', '人像')
        filters.removeTagFilter('tag-1')

        expect(filters.tagIds.value).toEqual(['tag-2'])
        filters.dispose()
    })

    it('重置清空全部筛选条件', () => {
        const filters = useLibraryFilters({ onChange: vi.fn() })
        filters.search.value = '海边'
        filters.favoriteOnly.value = true
        filters.filterByTag('tag-1', '风景')
        filters.reset()

        expect(filters.filter.value).toMatchObject({ search: '', favorite: false, tagIds: [] })
        filters.dispose()
    })

    it('筛选变化会通知面板重新取数，并切页签与关闭查看器', () => {
        const onChange = vi.fn()
        const onSwitchToAssets = vi.fn()
        const onCloseViewer = vi.fn()
        const filters = useLibraryFilters({ onChange, onSwitchToAssets, onCloseViewer })

        filters.filterByTag('tag-1', '风景')

        expect(onSwitchToAssets).toHaveBeenCalledTimes(1)
        expect(onCloseViewer).toHaveBeenCalledTimes(1)
        expect(onChange).toHaveBeenCalled()
        filters.dispose()
    })

    it('空白标签 ID 被忽略', () => {
        const onChange = vi.fn()
        const filters = useLibraryFilters({ onChange })
        filters.filterByTag('   ', '风景')

        expect(filters.tagIds.value).toEqual([])
        expect(onChange).not.toHaveBeenCalled()
        filters.dispose()
    })
})
