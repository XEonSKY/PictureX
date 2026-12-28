// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import AssetThumb from '../../../../src/renderer/components/asset-view/AssetThumb.vue'

describe('AssetThumb 瞬时失败重试', () => {
    it('主图加载失败后不固化破图，短暂等待后重建 img 重试', async () => {
        const wrapper = mount(AssetThumb, {
            props: { src: 'pxasset://thumb?exp=1', priority: 'high' },
            global: { stubs: { PxIcon: true } },
        })
        const image = wrapper.find('.thumb__img')
        expect(image.exists()).toBe(true)

        await image.trigger('error')
        await nextTick()
        expect(wrapper.find('.thumb__img').exists()).toBe(false)
        expect(wrapper.find('.thumb__broken').exists()).toBe(false)

        await new Promise((resolve) => setTimeout(resolve, 850))
        await nextTick()
        const retried = wrapper.find('.thumb__img')
        expect(retried.exists()).toBe(true)
        // 重试期间图片元素隐藏，成功前不显示浏览器破图图标。
        expect(retried.classes()).not.toContain('thumb__img--ready')
        await retried.trigger('load')
        await nextTick()
        expect(wrapper.find('.thumb__img').classes()).toContain('thumb__img--ready')
        wrapper.unmount()
    })

    it('快速滚动期间 deferLoad 暂缓设置图片地址，停稳后才发起请求', async () => {
        const wrapper = mount(AssetThumb, {
            props: {
                src: 'pxasset://thumb?exp=2&defer=1',
                priority: 'high',
                deferLoad: true,
            },
            global: { stubs: { PxIcon: true } },
        })
        expect(wrapper.find('.thumb__img').exists()).toBe(true)
        expect(wrapper.find('.thumb__img').attributes('src')).toBeUndefined()

        await wrapper.setProps({ deferLoad: false })
        await nextTick()
        expect(wrapper.find('.thumb__img').attributes('src')).toBe('pxasset://thumb?exp=2&defer=1')
        wrapper.unmount()
    })
})
