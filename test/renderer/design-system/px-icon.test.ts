// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import PxIcon from '../../../src/renderer/design-system/components/PxIcon.vue'
import { pxIcons, type PxIconName } from '../../../src/renderer/design-system/icons'

describe('PxIcon 图标加载', () => {
    it('策展表中的每个图标都能解析并渲染 SVG', async () => {
        const names = Object.keys(pxIcons) as PxIconName[]
        expect(names.length).toBeGreaterThan(0)

        const Harness = defineComponent({
            render: () =>
                h(
                    'div',
                    names.map((name) => h(PxIcon, { key: name, name })),
                ),
        })
        const wrapper = mount(Harness)
        await vi.waitFor(
            () => {
                expect(wrapper.findAll('svg'), '仍有图标未渲染 SVG').toHaveLength(names.length)
            },
            { timeout: 15_000 },
        )
        wrapper.unmount()
    })
})
