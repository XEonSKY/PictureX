// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import PixivAccountCard from '../../../../src/renderer/pixiv/components/PixivAccountCard.vue'
import { registerMessages, unregisterMessages } from '../../../../src/renderer/util/i18n'
import { pixivMessages } from '../../../../src/renderer/pixiv/lib/messages'

const mocks = vi.hoisted(() => ({
    getPixivMe: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => ({
    getPixivMe: mocks.getPixivMe,
}))

describe('Pixiv 页头账号头像', () => {
    beforeAll(() => {
        registerMessages('test-pixiv-account-card', pixivMessages)
    })

    afterAll(() => {
        unregisterMessages('test-pixiv-account-card')
    })

    afterEach(() => {
        vi.clearAllMocks()
    })

    it('点击已登录头像直接打开个人页面，不渲染资料卡内容', async () => {
        mocks.getPixivMe.mockResolvedValue({
            userId: '42',
            userName: '画师',
            account: 'artist',
            avatarUrl: null,
            avatarLocalUrl: null,
            coverUrl: null,
            coverLocalUrl: null,
            followingCount: 1,
            followerCount: 2,
            totalWorks: 3,
            following: false,
        })
        const wrapper = mount(PixivAccountCard, {
            props: { configured: true, fallbackName: '画师' },
            global: {
                stubs: {
                    PixivAvatar: true,
                    PxPixivLogo: true,
                    PxSpin: true,
                },
            },
        })
        await flushPromises()
        const trigger = wrapper.find('button.account__trigger')
        expect(trigger.exists()).toBe(true)
        expect(wrapper.find('.account__links').exists()).toBe(false)
        await trigger.trigger('click')
        expect(wrapper.emitted('me')).toHaveLength(1)
    })

    it('未登录时点击拉起授权，等待中再点取消', async () => {
        const wrapper = mount(PixivAccountCard, {
            props: { configured: false },
            global: {
                stubs: {
                    PixivAvatar: true,
                    PxPixivLogo: true,
                    PxSpin: true,
                },
            },
        })
        await wrapper.find('button.account__trigger--guest').trigger('click')
        expect(wrapper.emitted('signin')).toHaveLength(1)

        await wrapper.setProps({ authorizing: true })
        await wrapper.find('button.account__trigger--guest').trigger('click')
        expect(wrapper.emitted('cancel')).toHaveLength(1)
    })
})
