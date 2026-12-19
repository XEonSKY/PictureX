// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { APP_EVENTS, dispatchAppEvent } from '../../../src/renderer/util/app-events'
import {
    resetPageScroll,
    resetScrollTop,
    useNavHome,
} from '../../../src/renderer/util/use-nav-home'

describe('侧栏回到页面首页', () => {
    it('只响应对应视图，卸载后解绑', async () => {
        const reset = vi.fn()
        const page = defineComponent({
            setup() {
                useNavHome({ view: 'tasks', reset })
                return () => h('div')
            },
        })
        const wrapper = mount(page)

        dispatchAppEvent(APP_EVENTS.navHome, 'albums')
        await nextTick()
        expect(reset).not.toHaveBeenCalled()

        dispatchAppEvent(APP_EVENTS.navHome, 'tasks')
        await nextTick()
        expect(reset).toHaveBeenCalledTimes(1)

        wrapper.unmount()
        dispatchAppEvent(APP_EVENTS.navHome, 'tasks')
        await nextTick()
        expect(reset).toHaveBeenCalledTimes(1)
    })

    it('等容器出现后再回到顶部', async () => {
        const scroller = ref<{ scrollTop: number } | null>(null)
        const done = resetScrollTop(() => scroller.value)
        // 模拟容器晚于复位调用创建，并且带着上次的滚动位置。
        scroller.value = { scrollTop: 480 }
        await done
        expect(scroller.value.scrollTop).toBe(0)
    })

    it('按页面根节点批量复位所有子滚动容器', async () => {
        const root = document.createElement('section')
        const list = document.createElement('div')
        const rail = document.createElement('div')
        list.scrollTop = 320
        rail.scrollTop = 96
        root.append(list, rail)

        await resetPageScroll(() => root)

        expect(list.scrollTop).toBe(0)
        expect(rail.scrollTop).toBe(0)
    })
})
