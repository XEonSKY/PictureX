// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import VideoPlayer from '../../../src/renderer/components/VideoPlayer.vue'

/** 每个用例的挂载实例，统一卸载避免残留计时器。 */
let wrapper: ReturnType<typeof mount> | null = null

beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined)
    Object.defineProperty(HTMLMediaElement.prototype, 'getVideoPlaybackQuality', {
        configurable: true,
        value: () => ({ droppedVideoFrames: 0, totalVideoFrames: 0 }),
    })
})

afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.restoreAllMocks()
})

describe('VideoPlayer', () => {
    it('直出模式跳过引擎准备，渲染视频与控制条', async () => {
        wrapper = mount(VideoPlayer, {
            props: {
                albumId: 'aaaaaaaaaaaa',
                seq: 1,
                directUrl: '/media/demo.mp4',
                title: '演示视频',
            },
        })
        await flushPromises()

        const video = wrapper.get('video')
        expect(video.attributes('src')).toBe('/media/demo.mp4')
        expect(wrapper.find('.video-player__controls').exists()).toBe(true)
        expect(video.attributes('aria-label')).toBeUndefined()
    })

    it('元数据就绪后发出尺寸与时长事件', async () => {
        wrapper = mount(VideoPlayer, {
            props: { albumId: 'aaaaaaaaaaaa', seq: 2, directUrl: '/media/demo.mp4' },
        })
        await flushPromises()
        const video = wrapper.get('video')
        Object.defineProperty(video.element, 'duration', { configurable: true, value: 12.5 })
        Object.defineProperty(video.element, 'videoWidth', { configurable: true, value: 640 })
        Object.defineProperty(video.element, 'videoHeight', { configurable: true, value: 360 })

        await video.trigger('loadedmetadata')
        expect(wrapper.emitted('metadata')?.[0]?.[0]).toEqual({
            width: 640,
            height: 360,
            durationMs: 12500,
        })
    })

    it('点击播放按钮调用媒体元素，卸载时暂停并释放来源', async () => {
        wrapper = mount(VideoPlayer, {
            props: { albumId: 'aaaaaaaaaaaa', seq: 3, directUrl: '/media/demo.mp4' },
        })
        await flushPromises()
        const video = wrapper.get('video')
        const pauseSpy = vi.spyOn(video.element, 'pause')

        await wrapper.get('.video-player__button--play').trigger('click')
        await flushPromises()
        // oxlint-disable-next-line typescript/unbound-method -- 断言需要引用原型上的方法本身
        expect(HTMLMediaElement.prototype.play).toHaveBeenCalled()

        wrapper.unmount()
        expect(pauseSpy).toHaveBeenCalled()
        expect(video.element.hasAttribute('src')).toBe(false)
        wrapper = null
    })
})
