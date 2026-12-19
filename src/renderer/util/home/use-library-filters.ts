/**
 * 图库筛选状态。
 *
 * 关键词、仅收藏与标签筛选在图库里可叠加，归一化后交给引擎取数；
 * 这里只管筛选状态与变更动作，续页游标与取数仍由面板负责。
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'
import { normalizeLibraryFilter, type LibraryFilter } from '../library-feed'

/** 关键词输入的防抖毫秒数。 */
const SEARCH_DEBOUNCE_MS = 300

/** 筛选状态选项。 */
export interface UseLibraryFiltersOptions {
    /** 筛选条件变化：面板在这里重置总数与游标并重新取数。 */
    readonly onChange: () => void
    /** 切到资产页签。 */
    readonly onSwitchToAssets?: () => void
    /** 关闭查看器：标签筛选会让当前查看的资产失效。 */
    readonly onCloseViewer?: () => void
}

/** 图库筛选状态。 */
export interface LibraryFilterState {
    /** 关键词输入。 */
    readonly search: Ref<string>
    /** 是否只看收藏。 */
    readonly favoriteOnly: Ref<boolean>
    /** 已选标签 ID；空数组表示不筛选。 */
    readonly tagIds: Ref<string[]>
    /** 标签 ID 到显示名的缓存。 */
    readonly tagNames: Ref<Record<string, string>>
    /** 归一化后的筛选条件。 */
    readonly filter: ComputedRef<LibraryFilter>
    /** 立即提交关键词（取消待触发的防抖）。 */
    readonly submitSearch: () => void
    /** 按标签筛选；再次点击同一标签即移除。 */
    readonly filterByTag: (id: string, name: string) => void
    /** 清除标签筛选，保留关键词与仅收藏。 */
    readonly clearTagFilter: () => void
    /** 从多标签筛选中移除一个标签。 */
    readonly removeTagFilter: (id: string) => void
    /** 重置全部筛选条件。 */
    readonly reset: () => void
    /** 释放防抖计时器。 */
    readonly dispose: () => void
}

/**
 * 创建图库筛选状态。
 *
 * @param options 变更回调
 * @returns 筛选状态
 */
export function useLibraryFilters(options: UseLibraryFiltersOptions): LibraryFilterState {
    const search = ref('')
    const favoriteOnly = ref(false)
    const tagIds = ref<string[]>([])
    const tagNames = ref<Record<string, string>>({})
    /** 关键词防抖计时器。 */
    let searchTimer: number | undefined

    const filter = computed<LibraryFilter>(() =>
        normalizeLibraryFilter({
            search: search.value,
            favorite: favoriteOnly.value,
            tagIds: tagIds.value,
        }),
    )

    /**
     * 取消待触发的关键词防抖。
     *
     * @returns 无
     */
    function cancelSearchTimer(): void {
        if (searchTimer !== undefined) {
            window.clearTimeout(searchTimer)
            searchTimer = undefined
        }
    }

    /**
     * 立即提交关键词。
     *
     * @returns 无
     */
    function submitSearch(): void {
        cancelSearchTimer()
        options.onChange()
    }

    /**
     * 按标签筛选：切到资产页签并重新取第一页。
     *
     * 关键词与「仅收藏」保持原样，三种筛选可叠加。
     *
     * @param id 标签 ID
     * @param name 标签显示名
     * @returns 无
     */
    function filterByTag(id: string, name: string): void {
        const nextTagId = id.trim()
        if (!nextTagId) {
            return
        }
        options.onSwitchToAssets?.()
        // 已选标签再次点击即移除，支持多标签同时筛选。
        tagIds.value = tagIds.value.includes(nextTagId)
            ? tagIds.value.filter((value) => value !== nextTagId)
            : [...tagIds.value, nextTagId]
        tagNames.value = { ...tagNames.value, [nextTagId]: name }
        options.onCloseViewer?.()
        options.onChange()
    }

    /**
     * 清除标签筛选，保留关键词与「仅收藏」。
     *
     * @returns 无
     */
    function clearTagFilter(): void {
        if (tagIds.value.length === 0) {
            return
        }
        tagIds.value = []
        tagNames.value = {}
        options.onChange()
    }

    /**
     * 从多标签筛选中移除一个标签。
     *
     * @param id 标签 ID
     * @returns 无
     */
    function removeTagFilter(id: string): void {
        if (!tagIds.value.includes(id)) {
            return
        }
        tagIds.value = tagIds.value.filter((value) => value !== id)
        options.onChange()
    }

    /**
     * 重置图库筛选：清空关键词、仅收藏与标签。
     *
     * @returns 无
     */
    function reset(): void {
        favoriteOnly.value = false
        search.value = ''
        tagIds.value = []
        tagNames.value = {}
        options.onChange()
    }

    // 关键词防抖只保留最后一次：输入期间在路上的旧请求回来后会因 key 不匹配被丢弃。
    watch(search, () => {
        cancelSearchTimer()
        searchTimer = window.setTimeout(() => {
            searchTimer = undefined
            options.onChange()
        }, SEARCH_DEBOUNCE_MS)
    })

    watch(favoriteOnly, () => {
        options.onChange()
    })

    return {
        search,
        favoriteOnly,
        tagIds,
        tagNames,
        filter,
        submitSearch,
        filterByTag,
        clearTagFilter,
        removeTagFilter,
        reset,
        dispose: cancelSearchTimer,
    }
}
