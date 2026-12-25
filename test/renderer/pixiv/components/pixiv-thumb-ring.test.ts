// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import PixivThumbRing from '../../../../src/renderer/pixiv/components/PixivThumbRing.vue'

/**
 * 挂载进度环并桩掉图标，聚焦环自身状态类与交互。
 *
 * @param status 视觉状态
 * @param progress 0..1 进度，null 为不确定态
 * @returns 挂载结果
 */
function mountRing(status: 'loading' | 'success' | 'error', progress: number | null = null) {
    return mount(PixivThumbRing, {
        props: { status, progress, size: 36, retryLabel: '重新加载' },
        global: { stubs: { PxIcon: true } },
    })
}

describe('Pixiv 缩略图进度环', () => {
    it('取图中无进度时旋转，失败终态不再旋转并显示重试入口', async () => {
        const wrapper = mountRing('loading')
        expect(wrapper.classes()).toContain('thumb-ring--indeterminate')
        expect(wrapper.attributes('aria-busy')).toBe('true')

        // 上游 404/删除：失败后必须停止旋转并露出重试按钮，不能再像还在加载。
        await wrapper.setProps({ status: 'error' })
        expect(wrapper.classes()).toContain('thumb-ring--error')
        expect(wrapper.classes()).not.toContain('thumb-ring--indeterminate')
        expect(wrapper.attributes('aria-busy')).toBe('false')
        expect(wrapper.find('.thumb-ring__retry').exists()).toBe(true)
        // 完整静止环用于承载错误色，进度条不再伪装成取图中。
        expect(wrapper.find('.thumb-ring__arc').attributes('stroke-dashoffset')).toBe('0')

        await wrapper.find('.thumb-ring__retry').trigger('click')
        expect(wrapper.emitted('retry')).toHaveLength(1)
        wrapper.unmount()
    })

    it('取图中带可信进度时按确定态绘制，不旋转', () => {
        const wrapper = mountRing('loading', 0.5)
        expect(wrapper.classes()).not.toContain('thumb-ring--indeterminate')
        expect(wrapper.attributes('aria-valuenow')).toBe('50')
        wrapper.unmount()
    })
})
