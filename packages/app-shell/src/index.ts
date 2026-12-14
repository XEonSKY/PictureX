/** 通用应用外壳：视图、导航与设置贡献的注册表与布局组件。 */
export { createAppRegistry } from './registry'
export type { AppRegistry } from './registry'
export { default as AppNav } from './components/AppNav.vue'
export { default as AppShell } from './components/AppShell.vue'
export type {
    AppContribution,
    AppNavItem,
    AppNavSection,
    AppSettingsCategoryContribution,
    AppSettingsPanelContribution,
    AppViewContribution,
} from './types'
