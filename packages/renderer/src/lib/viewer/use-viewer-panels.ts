import { computed, ref, type ComputedRef, type Ref } from 'vue'

/** 详情抽屉里可打开的面板条目。 */
export interface ViewerPanelEntry {
    /** 稳定键；插件扩展页用 `panel:<key>` 打开 */
    readonly key: string
}

/** 查看器面板的依赖。 */
export interface ViewerPanelsOptions {
    /** 是否处于回收站：详情、标签与相似都依赖活动索引，回收站不提供 */
    readonly trash: Ref<boolean>
    /** 当前资产匹配的插件扩展页 */
    readonly matchedPanels: ComputedRef<readonly ViewerPanelEntry[]>
}

/** 查看器面板状态与开合操作。 */
export interface ViewerPanelsState {
    /** 详情面板是否打开 */
    readonly infoOpen: Ref<boolean>
    /** 标签面板是否打开 */
    readonly tagOpen: Ref<boolean>
    /** 相似结果面板是否打开 */
    readonly similarOpen: Ref<boolean>
    /** 详情抽屉默认打开的扩展页键 */
    readonly infoPreferredPage: Ref<string | null>
    /** 是否有任一抽屉面板打开 */
    readonly panelOpen: ComputedRef<boolean>
    /** 收起所有侧边面板 */
    readonly closePanels: () => void
    /** 打开或收起详情面板 */
    readonly toggleInfo: (preferredPage?: string | null) => void
    /** 切换标签面板 */
    readonly toggleTags: () => void
    /** 打开第一个插件扩展页 */
    readonly toggleFirstPanel: () => void
}

/**
 * 查看器详情抽屉的开合状态。
 *
 * 详情、标签、相似三块共用同一抽屉位，任一时刻最多打开一个；
 * 插件扩展页在详情抽屉内，按入口决定默认页。
 *
 * @param options 回收站与插件扩展页
 * @returns 面板状态与开合操作
 */
export function useViewerPanels(options: ViewerPanelsOptions): ViewerPanelsState {
    const infoOpen = ref(false)
    const tagOpen = ref(false)
    const similarOpen = ref(false)
    const infoPreferredPage = ref<string | null>(null)

    const panelOpen = computed(() => infoOpen.value || tagOpen.value || similarOpen.value)

    /**
     * 收起所有侧边面板。
     *
     * @returns 无
     */
    function closePanels(): void {
        infoOpen.value = false
        tagOpen.value = false
        similarOpen.value = false
    }

    /**
     * 打开或收起详情面板；面板已打开时再按一次即收起。
     *
     * @param preferredPage 默认扩展页键；为空表示本地详情
     * @returns 无
     */
    function toggleInfo(preferredPage: string | null = null): void {
        if (options.trash.value) {
            return
        }
        if (infoOpen.value && infoPreferredPage.value === preferredPage) {
            infoOpen.value = false
            return
        }
        infoPreferredPage.value = preferredPage
        infoOpen.value = true
        tagOpen.value = false
        similarOpen.value = false
    }

    /**
     * 切换标签面板；与详情面板同一抽屉位互斥。
     *
     * @returns 无
     */
    function toggleTags(): void {
        if (options.trash.value) {
            return
        }
        tagOpen.value = !tagOpen.value
        if (tagOpen.value) {
            infoOpen.value = false
            similarOpen.value = false
        }
    }

    /**
     * 打开详情抽屉里的第一个插件扩展页；没有匹配页时不响应。
     *
     * @returns 无
     */
    function toggleFirstPanel(): void {
        const panel = options.matchedPanels.value[0]
        if (!panel) {
            return
        }
        if (infoOpen.value && infoPreferredPage.value === panel.key) {
            infoOpen.value = false
            return
        }
        toggleInfo(panel.key)
    }

    return {
        infoOpen,
        tagOpen,
        similarOpen,
        infoPreferredPage,
        panelOpen,
        closePanels,
        toggleInfo,
        toggleTags,
        toggleFirstPanel,
    }
}
