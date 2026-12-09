import { beforeEach, describe, expect, it } from 'vitest'
import type { AssetSummary } from '@picturex/contracts'
import { t, setLocale } from '../../src/lib/i18n'
import {
    groupAssets,
    isPluginView,
    pluginNavItems,
    pluginViews,
    registerRendererPlugin,
    resetPluginRegistry,
    unregisterRendererPlugin,
} from '../../src/lib/plugin-registry'

/** 构造最小资产。 */
function asset(seq: number): AssetSummary {
    return { seq, filename: `a_${String(seq)}.jpg` } as unknown as AssetSummary
}

beforeEach(() => {
    resetPluginRegistry()
    setLocale('zh-CN')
})

describe('渲染层插件注册表', () => {
    it('注册后提供视图、导航与插件文案', () => {
        registerRendererPlugin({
            id: 'demo',
            views: [
                {
                    key: 'demo',
                    labelKey: 'nav.demo',
                    icon: 'picture',
                    order: 5,
                    component: {} as never,
                },
            ],
            messages: { 'zh-CN': { 'nav.demo': '演示' }, 'en-US': { 'nav.demo': 'Demo' } },
        })

        expect(isPluginView('demo')).toBe(true)
        expect(pluginViews.value).toHaveLength(1)
        expect(pluginNavItems.value[0]).toMatchObject({ key: 'demo', labelKey: 'nav.demo' })
        expect(t('nav.demo')).toBe('演示')
    })

    it('注销后视图与文案一起移除', () => {
        registerRendererPlugin({
            id: 'demo',
            views: [
                {
                    key: 'demo',
                    labelKey: 'nav.demo',
                    component: {} as never,
                },
            ],
            messages: { 'zh-CN': { 'nav.demo': '演示' } },
        })
        unregisterRendererPlugin('demo')

        expect(isPluginView('demo')).toBe(false)
        expect(t('nav.demo')).toBe('nav.demo')
    })

    it('按 order 依次应用资产分组', () => {
        registerRendererPlugin({
            id: 'group',
            assetGroups: [{ key: 'keep-first', order: 1, group: (items) => items.slice(0, 1) }],
        })

        expect(groupAssets([asset(1), asset(2)])).toHaveLength(1)
    })
})
