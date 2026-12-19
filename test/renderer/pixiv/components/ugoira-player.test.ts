// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UgoiraPlayer from '../../../../src/renderer/pixiv/components/UgoiraPlayer.vue'
import { convertUgoira, getUgoiraMeta } from '../../../../src/renderer/pixiv/api/pixiv'

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => ({
    convertUgoira: vi.fn(),
    getUgoiraMeta: vi.fn(),
}))

vi.mock('../../../../src/renderer/util/i18n', () => ({
    t: (key: string) => key,
}))

/** 每个用例的挂载实例。 */
let wrapper: ReturnType<typeof mount> | null = null

beforeEach(() => {
    vi.mocked(getUgoiraMeta).mockResolvedValue({
        illustId: '100',
        frameCount: 2,
        durationMs: 160,
    })
    vi.mocked(convertUgoira).mockResolvedValue({
        url: '/cache/animation.webp',
        frameCount: 2,
        durationMs: 160,
    })
})

afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    vi.clearAllMocks()
})

describe('UgoiraPlayer 打开即转换', () => {
    it('挂载后自动加载元数据并开始转换', async () => {
        wrapper = mount(UgoiraPlayer, {
            props: {
                illustId: '100',
                active: true,
                coverUrl: '/cache/cover.webp',
                label: '动图作品',
            },
        })
        await flushPromises()

        expect(getUgoiraMeta).toHaveBeenCalledWith('100')
        expect(convertUgoira).toHaveBeenCalledWith('100')
        expect(wrapper.get('.ugoira__image').attributes('src')).toBe('/cache/animation.webp')
    })

    it('转换期间展示封面与骨架，不出现空白', async () => {
        vi.mocked(convertUgoira).mockReturnValue(new Promise(() => undefined))
        wrapper = mount(UgoiraPlayer, {
            props: { illustId: '101', active: true, coverUrl: '/cache/cover.webp' },
        })
        await flushPromises()

        expect(wrapper.get('.ugoira__cover').attributes('src')).toBe('/cache/cover.webp')
        expect(wrapper.get('.ugoira__hint').text()).toBe('pixiv.ugoira.converting')
    })

    it('失败后展示错误与重试按钮，点击重试再次转换', async () => {
        vi.mocked(convertUgoira)
            .mockRejectedValueOnce(new Error('ffmpeg 编码失败'))
            .mockResolvedValueOnce({
                url: '/cache/animation.gif',
                frameCount: 2,
                durationMs: 160,
            })
        wrapper = mount(UgoiraPlayer, {
            props: { illustId: '102', active: true, coverUrl: '/cache/cover.webp' },
        })
        await flushPromises()

        expect(wrapper.get('.ugoira__error').text()).toBe('pixiv.ugoira.failed')
        expect(wrapper.get('.ugoira__detail').text()).toBe('ffmpeg 编码失败')
        expect(convertUgoira).toHaveBeenCalledTimes(1)

        await wrapper.get('.ugoira__fallback button').trigger('click')
        await flushPromises()

        expect(convertUgoira).toHaveBeenCalledTimes(2)
        expect(wrapper.get('.ugoira__image').attributes('src')).toBe('/cache/animation.gif')
    })

    it('关闭或切走后旧转换回包不再上屏', async () => {
        let resolveConvert: (value: {
            url: string
            frameCount: number
            durationMs: number
        }) => void = () => undefined
        vi.mocked(convertUgoira).mockReturnValue(
            new Promise((resolve) => {
                resolveConvert = resolve
            }),
        )
        wrapper = mount(UgoiraPlayer, {
            props: { illustId: '103', active: true },
        })
        await flushPromises()
        await wrapper.setProps({ active: false })
        resolveConvert({ url: '/cache/late.webp', frameCount: 2, durationMs: 160 })
        await flushPromises()

        expect(wrapper.find('.ugoira__image').exists()).toBe(false)
        expect(wrapper.find('.ugoira__hint').exists()).toBe(false)
    })
})
