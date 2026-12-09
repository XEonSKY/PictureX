import { computed, ref } from 'vue'
import type { ComputedRef } from 'vue'
import type {
    AppContribution,
    AppNavItem,
    AppSettingsCategoryContribution,
    AppSettingsPanelContribution,
    AppViewContribution,
} from './types'

/** 按 key 去重；后出现的值覆盖先出现的值，并保留首次出现的位置。 */
function dedupeByKey<T extends { key: string }>(items: readonly T[]): T[] {
    const map = new Map<string, T>()
    for (const item of items) {
        map.set(item.key, item)
    }
    return [...map.values()]
}

/** 按 order 升序稳定排序；未提供 order 时视为 0。 */
function sortByOrder<T extends { order?: number }>(items: T[]): T[] {
    return items.sort((left, right) => (left.order ?? 0) - (right.order ?? 0))
}

/** 通用应用外壳注册表：聚合视图、导航与设置贡献。 */
export interface AppRegistry {
    /** 视图 key 到视图贡献的映射；同 key 后注册者覆盖先注册者。 */
    readonly viewMap: ComputedRef<ReadonlyMap<string, AppViewContribution>>
    /** 去重、过滤 hidden 并按 order 排序后的完整导航项。 */
    readonly navItems: ComputedRef<readonly AppNavItem[]>
    /** 主区导航项（section 缺省视为 primary）。 */
    readonly primaryNavItems: ComputedRef<readonly AppNavItem[]>
    /** 底栏导航项（section 为 footer）。 */
    readonly footerNavItems: ComputedRef<readonly AppNavItem[]>
    /** 去重并按 order 排序后的设置分类。 */
    readonly settingsCategories: ComputedRef<readonly AppSettingsCategoryContribution[]>
    /** 去重并按 order 排序后的设置面板。 */
    readonly settingsPanels: ComputedRef<readonly AppSettingsPanelContribution[]>
    /** 注册或整体覆盖一份贡献。 */
    register(contribution: AppContribution): void
    /** 按注册者 id 注销其全部贡献。 */
    unregister(id: string): void
    /** 清空全部贡献。 */
    clear(): void
    /** 判断某个视图 key 是否已注册。 */
    hasView(key: string): boolean
}

/**
 * 创建一个响应式的应用外壳注册表。
 *
 * 内部按注册者 id 保存贡献，所有聚合结果都由 revision 驱动重新计算，
 * 因此宿主可以在任意时刻注册、覆盖或注销插件贡献。
 *
 * @returns 新的注册表实例
 */
export function createAppRegistry(): AppRegistry {
    /** 按注册者 id 保存的贡献集合，Map 保持注册顺序。 */
    const contributions = new Map<string, AppContribution>()
    /** 注册版本号：每次变更自增，驱动所有 computed 失效。 */
    const revision = ref(0)

    /**
     * 按注册顺序读取贡献快照，并订阅版本号。
     *
     * @returns 当前贡献列表
     */
    function orderedContributions(): AppContribution[] {
        void revision.value
        return [...contributions.values()]
    }

    const viewMap = computed<ReadonlyMap<string, AppViewContribution>>(() => {
        const map = new Map<string, AppViewContribution>()
        for (const contribution of orderedContributions()) {
            for (const view of contribution.views ?? []) {
                map.set(view.key, view)
            }
        }
        return map
    })

    const navItems = computed<readonly AppNavItem[]>(() => {
        const collected: AppNavItem[] = []
        for (const contribution of orderedContributions()) {
            for (const view of contribution.views ?? []) {
                if (view.nav) {
                    collected.push({ ...view.nav, key: view.key })
                }
            }
            for (const item of contribution.navItems ?? []) {
                collected.push(item)
            }
        }
        const visible = dedupeByKey(collected).filter((item) => item.hidden !== true)
        return sortByOrder(visible)
    })

    const primaryNavItems = computed<readonly AppNavItem[]>(() =>
        navItems.value.filter((item) => (item.section ?? 'primary') === 'primary'),
    )

    const footerNavItems = computed<readonly AppNavItem[]>(() =>
        navItems.value.filter((item) => item.section === 'footer'),
    )

    const settingsCategories = computed<readonly AppSettingsCategoryContribution[]>(() => {
        const collected = orderedContributions().flatMap(
            (contribution) => contribution.settingsCategories ?? [],
        )
        return sortByOrder(dedupeByKey(collected))
    })

    const settingsPanels = computed<readonly AppSettingsPanelContribution[]>(() => {
        const collected = orderedContributions().flatMap(
            (contribution) => contribution.settingsPanels ?? [],
        )
        return sortByOrder(dedupeByKey(collected))
    })

    /**
     * 注册或整体覆盖一份贡献。
     *
     * @param contribution 注册者贡献
     * @returns 无
     */
    function register(contribution: AppContribution): void {
        contributions.set(contribution.id, contribution)
        revision.value += 1
    }

    /**
     * 注销某个注册者的全部贡献。
     *
     * @param id 注册者 id
     * @returns 无
     */
    function unregister(id: string): void {
        if (contributions.delete(id)) {
            revision.value += 1
        }
    }

    /**
     * 清空全部贡献。
     *
     * @returns 无
     */
    function clear(): void {
        contributions.clear()
        revision.value += 1
    }

    /**
     * 判断视图是否已注册。
     *
     * @param key 视图 key
     * @returns 是否已注册
     */
    function hasView(key: string): boolean {
        return viewMap.value.has(key)
    }

    return {
        viewMap,
        navItems,
        primaryNavItems,
        footerNavItems,
        settingsCategories,
        settingsPanels,
        register,
        unregister,
        clear,
        hasView,
    }
}
