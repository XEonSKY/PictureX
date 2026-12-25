// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import PxStatePanel from '../../../../src/renderer/design-system/components/PxStatePanel.vue'

describe('PxStatePanel 加载态', () => {
    it('grid 态使用居中加载指示，不再铺占位方块', () => {
        const wrapper = mount(PxStatePanel, {
            props: { tone: 'grid', title: '正在加载' },
        })
        expect(wrapper.find('.state-panel__loading').exists()).toBe(true)
        expect(wrapper.find('.state-panel__loading-text').text()).toBe('正在加载')
        // 旧的一屏占位块必须消失，避免被误认成空卡片。
        expect(wrapper.find('.state-panel__tile').exists()).toBe(false)
        wrapper.unmount()
    })

    it('error 态仍给出重试按钮', async () => {
        const wrapper = mount(PxStatePanel, {
            props: { tone: 'error', title: '出错了', message: '网络异常', retryText: '重试' },
        })
        const buttons = wrapper.findAll('button')
        expect(buttons.length).toBeGreaterThan(0)
        await buttons[0]!.trigger('click')
        expect(wrapper.emitted('retry')).toHaveLength(1)
        wrapper.unmount()
    })
})
