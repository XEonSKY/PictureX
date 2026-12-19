import type { Component } from 'vue'

/** 导航分区：侧栏主区或底栏。 */
export type AppNavSection = 'primary' | 'footer'

/** 导航项：由外壳渲染成侧栏或底栏入口。 */
export interface AppNavItem {
    /** 唯一标识，也是切换视图时传给宿主的 key。 */
    key: string
    /** 显示文案；函数形式在渲染时求值，便于宿主跟随语言切换。 */
    label: string | (() => string)
    /** 图标名，由宿主注册的图标集解释。 */
    icon?: string
    /** 自定义图标组件，存在时优先于 icon。 */
    iconComponent?: Component
    /** 排序权重，升序排列；未提供时视为 0。 */
    order?: number
    /** 所属分区，缺省归入 primary。 */
    section?: AppNavSection
    /** 为 true 时保留视图注册但不进入侧栏。 */
    hidden?: boolean
}

/** 视图贡献：页面组件及其可选的导航、渲染参数。 */
export interface AppViewContribution {
    /** 视图唯一标识，同时作为导航 key 与页面缓存 key。 */
    key: string
    /** 视图组件。 */
    component: Component
    /** 随视图一起注册的导航项；传 null 表示不生成导航入口。 */
    nav?: Omit<AppNavItem, 'key'> | null
    /** 每次渲染前求值的组件 props。 */
    props?: () => Record<string, unknown>
    /** 每次渲染前求值的组件事件监听器。 */
    listeners?: () => Record<string, (...args: unknown[]) => void>
}
