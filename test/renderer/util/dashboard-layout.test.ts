import { describe, expect, it } from 'vitest'
import {
    dashboardCardKeys,
    normalizeDashboardLayout,
    useDashboardLayout,
} from '../../../src/renderer/util/dashboard-layout.ts'

describe('首页卡片布局', () => {
    it('缺失配置时返回全部卡片与默认顺序', () => {
        const layout = normalizeDashboardLayout(null)
        expect(layout.order).toEqual([...dashboardCardKeys])
        expect(layout.hidden).toEqual([])
    })

    it('保留用户顺序，补齐缺失卡片并丢弃未知键', () => {
        const layout = normalizeDashboardLayout({
            order: ['tags', 'unknown', 'tags', 'storage'],
            hidden: ['messages', 'unknown', 'messages'],
        })
        expect(layout.order.slice(0, 3)).toEqual(['tags', 'storage', 'recentAssets'])
        expect(new Set(layout.order)).toEqual(new Set(dashboardCardKeys))
        expect(layout.hidden).toEqual(['messages'])
    })

    it('支持隐藏与上下移动，并可恢复默认', () => {
        const { visible, toggleCard, moveCard, reset } = useDashboardLayout()
        reset()
        const first = visible.value[0]
        if (!first) {
            throw new Error('默认布局不应为空')
        }
        toggleCard(first)
        expect(visible.value.includes(first)).toBe(false)
        moveCard('tags', -1)
        expect(visible.value.at(-2)).toBe('tags')
        reset()
        expect(visible.value).toEqual([...dashboardCardKeys])
    })
})
