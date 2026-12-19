// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ViewerHistogram from '../../../../src/renderer/components/viewer/ViewerHistogram.vue'
import type { Histogram } from '../../../../src/renderer/util/viewer/histogram.ts'

/** 造一份最小直方图：四条通道各 4 桶。 */
const histogram: Histogram = {
    red: [1, 0, 2, 0],
    green: [0, 3, 0, 1],
    blue: [2, 2, 0, 0],
    luma: [0, 1, 2, 1],
    peak: 3,
}

describe('ViewerHistogram', () => {
    it('按四条通道渲染折线与无障碍文案', () => {
        const wrapper = mount(ViewerHistogram, {
            props: { histogram, label: '直方图' },
        })
        expect(wrapper.get('.histogram').attributes('role')).toBe('img')
        expect(wrapper.get('.histogram').attributes('aria-label')).toBe('直方图')
        expect(wrapper.findAll('polyline')).toHaveLength(4)
    })

    it('折线点数与桶数一致，峰值归一化到顶部', () => {
        const wrapper = mount(ViewerHistogram, {
            props: { histogram, label: '直方图' },
        })
        const points = wrapper.findAll('polyline')[0]?.attributes('points') ?? ''
        const pairs = points
            .trim()
            .split(/\s+/)
            .map((pair) => pair.split(',').map(Number) as [number, number])
        expect(pairs).toHaveLength(4)
        // 亮度峰值 = 3：计数 2 落在 y≈33.33，计数 1 落在 y≈66.67，计数 0 落在 y=100。
        expect(pairs[2]?.[0]).toBeCloseTo(66.67, 1)
        expect(pairs[2]?.[1]).toBeCloseTo(33.33, 1)
        expect(pairs[1]?.[1]).toBeCloseTo(66.67, 1)
    })

    it('高度可通过属性覆盖', () => {
        const wrapper = mount(ViewerHistogram, {
            props: { histogram, label: '直方图', height: 48 },
        })
        expect(wrapper.get('.histogram').attributes('style')).toContain('height: 48px')
    })
})
