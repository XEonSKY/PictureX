import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, type Ref } from 'vue'
import { matchesGlobalShortcut } from '@picturex/renderer/lib/keybindings'
import { usePreferences } from '@picturex/renderer/lib/preferences'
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

/**
 * 管理顶栏搜索框、提交关键词与 Ctrl+F 聚焦。
 *
 * 关键词与数据来源相互独立：来源仍由顶栏开关决定，本地走作品库搜索，在线走上游搜索。
 *
 * @param options 进入 / 退出搜索视图的动作
 * @returns 搜索状态与提交方法
 */
export function usePixivSearch(options: UsePixivSearchOptions): PixivSearchState {
    /** 顶栏搜索框内容。 */
    const searchInput = ref('')
    /** 搜索框实例：Ctrl+F 聚焦。 */
    const searchField = ref<{ focus: () => void } | null>(null)
    /** 已提交的搜索关键词：非空即停在搜索视图。 */
    const searchWord = ref('')
    const { revision: searchRevision, bump: bumpSearchRevision } =
        createPixivRevisionSignal('pixiv.search.revision')
    const { keybindings } = usePreferences()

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
        searchWord.value = word
        bumpSearchRevision()
        options.enter()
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

    onBeforeUnmount(unbindKeydown)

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
    }
}
