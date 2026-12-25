// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'
import AppShell from '../../../../src/renderer/shell/components/AppShell.vue'

/** 页面占位组件：只渲染一个可识别的根节点。 */
const Page = defineComponent({
    name: 'Page',
    setup() {
        return () => h('div', { class: 'page-stub' }, 'page')
    },
})

/** 导航占位组件：点击时向宿主发出 select。 */
const NavStub = defineComponent({
    name: 'AppNav',
    emits: ['select'],
    setup(_props, { emit }) {
        return () => h('button', { class: 'nav-stub', onClick: () => emit('select', 'albums') })
    },
})

describe('AppShell', () => {
    it('在页面根节点标记当前视图 key，供导航复位定位目标页', () => {
        const wrapper = mount(AppShell, {
            props: { view: 'albums', viewComponent: Page, navItems: [] },
            global: { stubs: { AppNav: NavStub } },
        })

        expect(wrapper.find('.app-shell__page').attributes('data-view')).toBe('albums')
    })

    it('点击导航项向宿主发出 select', async () => {
        const wrapper = mount(AppShell, {
            props: { view: 'albums', viewComponent: Page, navItems: [] },
            global: { stubs: { AppNav: NavStub } },
        })

        await wrapper.find('.nav-stub').trigger('click')
        expect(wrapper.emitted('select')).toEqual([['albums']])
    })
})
