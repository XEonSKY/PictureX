import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import type { PixivTrendingTag } from '@picturex/contracts'
import { matchesGlobalShortcut } from '@picturex/renderer/lib/keybindings'
import { usePreferences } from '@picturex/renderer/lib/preferences'
import { listPixivTrendingTags, suggestPixivSearch } from '../../api/pixiv'
import { usePixivOfflineMode } from '../pixiv-offline'
import { createPixivRevisionSignal } from './use-pixiv-revision'

/** 搜索组合式的参数。 */
export interface UsePixivSearchOptions {
    /** 提交搜索后进入搜索视图 */
    enter: () => void
    /** 退出搜索，回到进入搜索前的象限 */
    exit: () => void
}

/** 搜索状态。 */
export interface PixivSearchState {
    /** 顶栏搜索框内容 */
    searchInput: Ref<string>
    /** 模板 ref 写入函数：Ctrl+F 聚焦这里记录搜索框实例 */
    setSearchField: (value: unknown) => void
    /** 已提交的搜索关键词 */
    searchWord: Ref<string>
    /** 搜索刷新信号，重复回车同一个关键词时也重新读取 */
    searchRevision: Ref<number>
    /** 提交搜索 */
    submitSearch: () => void
    /** 退出搜索 */
    exitSearch: () => void
}

/** 搜索联想与历史。 */
export interface PixivSearchSuggestions {
    /** 联想面板是否展开 */
    open: Ref<boolean>
    /** 上游联想词 */
    words: Ref<string[]>
    /** 最近搜索（最新在前，最多 10 条） */
    history: Ref<string[]>
    /** 热门标签 */
    trending: Ref<PixivTrendingTag[]>
    /** 搜索框获得焦点：展开面板并按需拉取热门标签 */
    onFocus: () => void
    /** 搜索框失焦：延迟收起，给点击留出时间 */
    onBlur: () => void
    /** 选择一个候选词并立即搜索 */
    pick: (word: string) => void
}

/** 本地搜索历史存储键。 */
const historyStorageKey = 'picturex.pixiv.searchHistory'

/** 联想输入防抖毫秒。 */
const suggestDebounceMs = 220

/** 历史条数上限。 */
const historyLimit = 10

/**
 * 读取本地搜索历史。
 *
 * @returns 历史关键词；存储缺失或损坏时为空数组
 */
function readHistory(): string[] {
    if (typeof window === 'undefined') {
        return []
    }
    try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(historyStorageKey) ?? '[]')
        if (!Array.isArray(parsed)) {
            return []
        }
        return parsed
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .slice(0, historyLimit)
    } catch {
        return []
    }
}

/**
 * 写入本地搜索历史。
 *
 * @param words 历史关键词
 * @returns 无
 */
function writeHistory(words: readonly string[]): void {
    if (typeof window === 'undefined') {
        return
    }
    try {
        window.localStorage.setItem(historyStorageKey, JSON.stringify(words.slice(0, historyLimit)))
    } catch {
        // 存储不可用（隐私模式等）时只保留内存态。
    }
}

/**
 * 把关键词插到历史最前面并去重。
 *
 * @param words 现有历史
 * @param word 新关键词
 * @returns 新历史
 */
function pushHistory(words: readonly string[], word: string): string[] {
    return [word, ...words.filter((item) => item !== word)].slice(0, historyLimit)
}

/**
 * 管理顶栏搜索框、提交关键词、联想词与本地搜索历史。
 *
 * 关键词与数据来源相互独立：来源仍由顶栏开关决定，本地走作品库搜索，在线走上游搜索。
 *
 * @param options 进入 / 退出搜索视图的动作
 * @returns 搜索状态、提交方法与联想面板
 */
export function usePixivSearch(
    options: UsePixivSearchOptions,
): PixivSearchState & PixivSearchSuggestions {
    /** 顶栏搜索框内容。 */
    const searchInput = ref('')
    /** 搜索框实例：Ctrl+F 聚焦。 */
    const searchField = ref<{ focus: () => void } | null>(null)
    /** 已提交的搜索关键词：非空即停在搜索视图。 */
    const searchWord = ref('')
    const { revision: searchRevision, bump: bumpSearchRevision } =
        createPixivRevisionSignal('pixiv.search.revision')
    const { keybindings } = usePreferences()

    /** 联想面板是否展开。 */
    const suggestOpen = ref(false)
    /** 上游联想词。 */
    const suggestWords = ref<string[]>([])
    /** 本地搜索历史。 */
    const history = ref<string[]>(readHistory())
    /** 热门标签。 */
    const trending = ref<PixivTrendingTag[]>([])
    /** 热门标签是否已经在途/已完成，避免每次聚焦都重拉。 */
    let trendingLoaded = false
    /** 本地模式：联想词与热门标签都不请求上游。 */
    const offline = usePixivOfflineMode()
    /** 联想输入防抖计时器。 */
    let suggestTimer: ReturnType<typeof setTimeout> | undefined
    /** 当前联想请求序号：输入变化后丢弃过期结果。 */
    let suggestToken = 0

    /**
     * 记录一次搜索历史。
     *
     * @param word 关键词
     * @returns 无
     */
    function record(word: string): void {
        history.value = pushHistory(history.value, word)
        writeHistory(history.value)
    }

    /**
     * 拉取热门标签；失败时保持空列表。
     *
     * @returns 无
     */
    async function loadTrending(): Promise<void> {
        if (trendingLoaded || offline.value) {
            return
        }
        trendingLoaded = true
        try {
            const result = await listPixivTrendingTags()
            trending.value = result.items
        } catch {
            // 未登录或上游不可用：只显示本地历史，下次聚焦再试。
            trendingLoaded = false
        }
    }

    /**
     * 按当前输入拉取联想词；空串时清空并展示历史与热门。
     *
     * @param word 输入关键词
     * @returns 无
     */
    async function loadSuggestions(word: string): Promise<void> {
        const token = ++suggestToken
        if (word === '' || offline.value) {
            suggestWords.value = []
            return
        }
        try {
            const result = await suggestPixivSearch(word)
            if (token !== suggestToken) {
                return
            }
            suggestWords.value = result.words
        } catch {
            if (token === suggestToken) {
                suggestWords.value = []
            }
        }
    }

    watch(searchInput, (value) => {
        if (suggestTimer !== undefined) {
            globalThis.clearTimeout(suggestTimer)
            suggestTimer = undefined
        }
        suggestTimer = globalThis.setTimeout(() => {
            suggestTimer = undefined
            void loadSuggestions(value.trim())
        }, suggestDebounceMs)
    })

    /**
     * 搜索框获得焦点：展开面板并准备热门标签。
     *
     * @returns 无
     */
    function onFocus(): void {
        suggestOpen.value = true
        void loadTrending()
    }

    /**
     * 搜索框失焦：延迟收起，避免点击候选词时面板先消失。
     *
     * @returns 无
     */
    function onBlur(): void {
        globalThis.setTimeout(() => {
            suggestOpen.value = false
        }, 120)
    }

    /**
     * 选择候选词并立即搜索。
     *
     * @param word 候选词
     * @returns 无
     */
    function pick(word: string): void {
        const value = word.trim()
        if (value === '') {
            return
        }
        searchInput.value = value
        suggestOpen.value = false
        submitSearch()
    }

    /**
     * 提交搜索：回车或点搜索按钮进入搜索视图。
     *
     * @returns 无
     */
    function submitSearch(): void {
        const word = searchInput.value.trim()
        if (word === '') {
            return
        }
        record(word)
        quickSuggestClear()
        searchWord.value = word
        bumpSearchRevision()
        options.enter()
    }

    /**
     * 提交后清空联想词与面板。
     *
     * @returns 无
     */
    function quickSuggestClear(): void {
        suggestWords.value = []
        suggestOpen.value = false
        suggestToken += 1
    }

    /**
     * 退出搜索，回到进入搜索前的象限。
     *
     * @returns 无
     */
    function exitSearch(): void {
        options.exit()
    }

    /**
     * 全局快捷键：Ctrl+F 聚焦本页搜索框。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeydown(event: KeyboardEvent): void {
        if (!matchesGlobalShortcut(event, 'global.focusSearch', keybindings.value.overrides)) {
            return
        }
        event.preventDefault()
        searchField.value?.focus()
    }

    /**
     * 绑定 Ctrl+F 监听。
     *
     * @returns 无
     */
    function bindKeydown(): void {
        window.addEventListener('keydown', onKeydown)
    }

    /**
     * 解绑 Ctrl+F 监听。
     *
     * @returns 无
     */
    function unbindKeydown(): void {
        window.removeEventListener('keydown', onKeydown)
    }

    onMounted(bindKeydown)
    onActivated(bindKeydown)
    onDeactivated(unbindKeydown)
    onBeforeUnmount(() => {
        unbindKeydown()
        if (suggestTimer !== undefined) {
            globalThis.clearTimeout(suggestTimer)
        }
    })

    /**
     * 写入搜索框实例：模板用函数 ref 绑定，避免字符串 ref 在静态检查里被当成未使用。
     *
     * @param value 模板 ref 传入的组件实例
     * @returns 无
     */
    function setSearchField(value: unknown): void {
        searchField.value = (value as { focus: () => void } | null) ?? null
    }

    return {
        searchInput,
        setSearchField,
        searchWord,
        searchRevision,
        submitSearch,
        exitSearch,
        open: suggestOpen,
        words: suggestWords,
        history,
        trending,
        onFocus,
        onBlur,
        pick,
    }
}
