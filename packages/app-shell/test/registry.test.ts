import { describe, expect, it } from 'vitest'
import type { Component } from 'vue'
import { createAppRegistry } from '../src/registry'
import type { AppContribution, AppViewContribution } from '../src/types'

/** 生成一个占位视图组件。 */
const stub = { name: 'Stub' } as Component

/**
 * 构造一个视图贡献。
 *
 * @param key 视图 key
 * @param extra 额外字段
 * @returns 视图贡献
 */
function view(key: string, extra: Partial<AppViewContribution> = {}): AppViewContribution {
    return { key, component: stub, ...extra }
}

/**
 * 构造一份只有视图的贡献。
 *
 * @param id 注册者 id
 * @param views 视图列表
 * @returns 贡献
 */
function withViews(id: string, views: AppViewContribution[]): AppContribution {
    return { id, views }
}

describe('createAppRegistry', () => {
    it('注册后可通过 hasView 查询，注销后移除', () => {
        const registry = createAppRegistry()
        registry.register(withViews('builtin', [view('home')]))

        expect(registry.hasView('home')).toBe(true)
        expect(registry.viewMap.value.size).toBe(1)

        registry.unregister('builtin')

        expect(registry.hasView('home')).toBe(false)
        expect(registry.viewMap.value.size).toBe(0)
    })

    it('同 id 重复注册会整体覆盖旧贡献', () => {
        const registry = createAppRegistry()
        registry.register(withViews('builtin', [view('home'), view('settings')]))
        registry.register(withViews('builtin', [view('about')]))

        expect(registry.hasView('home')).toBe(false)
        expect(registry.hasView('settings')).toBe(false)
        expect(registry.hasView('about')).toBe(true)
        expect([...registry.viewMap.value.keys()]).toEqual(['about'])
    })

    it('同 key 的视图由后注册者覆盖', () => {
        const registry = createAppRegistry()
        const builtin = { name: 'Builtin' } as Component
        const plugin = { name: 'Plugin' } as Component

        registry.register(withViews('builtin', [{ key: 'home', component: builtin }]))
        registry.register(withViews('plugin', [{ key: 'home', component: plugin }]))

        expect(registry.viewMap.value.get('home')?.component).toBe(plugin)
        expect(registry.viewMap.value.size).toBe(1)
    })

    it('导航项合并视图 nav 与显式 navItems，并按 order 稳定排序', () => {
        const registry = createAppRegistry()
        registry.register({
            id: 'builtin',
            views: [
                view('home', { nav: { label: 'Home', order: 2 } }),
                view('settings', { nav: { label: 'Settings' } }),
            ],
            navItems: [
                { key: 'about', label: 'About', order: -1 },
                { key: 'hidden', label: 'Hidden', hidden: true },
            ],
        })

        expect(registry.navItems.value.map((item) => item.key)).toEqual([
            'about',
            'settings',
            'home',
        ])
        expect(registry.navItems.value.some((item) => item.key === 'hidden')).toBe(false)
    })

    it('同 key 导航项由后注册者覆盖，并保留首次出现的位置', () => {
        const registry = createAppRegistry()
        registry.register({
            id: 'builtin',
            navItems: [{ key: 'home', label: 'Builtin home', order: 1 }],
        })
        registry.register({
            id: 'plugin',
            navItems: [{ key: 'home', label: 'Plugin home', order: 1 }],
        })

        expect(registry.navItems.value).toHaveLength(1)
        expect(registry.navItems.value[0]?.label).toBe('Plugin home')
    })

    it('按 section 拆分主区与底栏，缺省归入 primary', () => {
        const registry = createAppRegistry()
        registry.register({
            id: 'builtin',
            navItems: [
                { key: 'home', label: 'Home' },
                { key: 'about', label: 'About', section: 'primary' },
                { key: 'settings', label: 'Settings', section: 'footer', order: 2 },
                { key: 'license', label: 'License', section: 'footer', order: 1 },
            ],
        })

        expect(registry.primaryNavItems.value.map((item) => item.key)).toEqual(['home', 'about'])
        expect(registry.footerNavItems.value.map((item) => item.key)).toEqual([
            'license',
            'settings',
        ])
    })

    it('设置分类与面板去重后按 order 排序', () => {
        const registry = createAppRegistry()
        registry.register({
            id: 'builtin',
            settingsCategories: [
                { key: 'general', label: 'General' },
                { key: 'advanced', label: 'Advanced', order: 2 },
                { key: 'about', label: 'About', order: 1 },
            ],
            settingsPanels: [
                { key: 'theme', label: 'Theme', category: 'general', component: stub, order: 3 },
                { key: 'locale', label: 'Locale', category: 'general', component: stub },
            ],
        })
        registry.register({
            id: 'plugin',
            settingsCategories: [{ key: 'advanced', label: 'Advanced (plugin)', order: 2 }],
            settingsPanels: [
                {
                    key: 'theme',
                    label: 'Plugin theme',
                    category: 'general',
                    component: stub,
                    order: 3,
                },
                { key: 'cache', label: 'Cache', category: 'advanced', component: stub, order: 1 },
            ],
        })

        expect(registry.settingsCategories.value.map((item) => item.key)).toEqual([
            'general',
            'about',
            'advanced',
        ])
        expect(registry.settingsCategories.value[2]?.label).toBe('Advanced (plugin)')
        expect(registry.settingsPanels.value.map((item) => item.key)).toEqual([
            'locale',
            'cache',
            'theme',
        ])
        expect(registry.settingsPanels.value[2]?.label).toBe('Plugin theme')
    })

    it('clear 清空全部贡献', () => {
        const registry = createAppRegistry()
        registry.register({
            id: 'builtin',
            views: [view('home')],
            navItems: [{ key: 'about', label: 'About' }],
            settingsCategories: [{ key: 'general', label: 'General' }],
        })

        registry.clear()

        expect(registry.viewMap.value.size).toBe(0)
        expect(registry.navItems.value).toHaveLength(0)
        expect(registry.settingsCategories.value).toHaveLength(0)
    })
})
