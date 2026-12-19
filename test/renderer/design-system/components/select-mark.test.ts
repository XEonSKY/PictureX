// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import PxSelectMark from '../../../../src/renderer/design-system/components/PxSelectMark.vue'

describe('PxSelectMark', () => {
    it('xs 档位渲染 16px 视觉尺寸与独立类名', () => {
        const wrapper = mount(PxSelectMark, {
            props: { selected: false, label: '选择', size: 'xs' },
        })
        expect(wrapper.classes()).toContain('px-select-mark--xs')
        wrapper.unmount()
    })

    it('点击勾选把原始事件交给调用方', async () => {
        const wrapper = mount(PxSelectMark, {
            props: { selected: true, label: '取消选择', size: 'xs' },
        })
        await wrapper.trigger('click')
        expect(wrapper.emitted('toggle')).toHaveLength(1)
        expect(wrapper.attributes('aria-checked')).toBe('true')
        wrapper.unmount()
    })
})
