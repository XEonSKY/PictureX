// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PixivTagPage, PixivTagSummary } from '../../../../src/renderer/contracts'
import { registerMessages, unregisterMessages } from '../../../../src/renderer/util/i18n'
import PixivTagsPage from '../../../../src/renderer/pixiv/components/PixivTagsPage.vue'
import { pixivMessages } from '../../../../src/renderer/pixiv/lib/messages'
import { setPixivOfflineMode } from '../../../../src/renderer/pixiv/lib/pixiv-offline'

const mocks = vi.hoisted(() => ({
    listPixivTags: vi.fn(),
    refreshPixivTagCovers: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => mocks)

/**
 * 构造标签摘要。
 *
 * @param tag 标签原文
 * @param overrides 覆盖字段
 * @returns 标签摘要
 */
function tag(tagName: string, overrides: Partial<PixivTagSummary> = {}): PixivTagSummary {
    return {
        tag: tagName,
        translatedName: '',
        coverLocalUrl: null,
        coverRemoteUrl: null,
        coverSource: 'placeholder',
        coverFetchedAt: 0,
        works: 1,
        localPages: 1,
        complete: false,
        ...overrides,
    }
}

/**
 * 挂载标签页并替换子组件与滚动指令。
 *
 * @returns 挂载结果
 */
function mountPage() {
    return mount(PixivTagsPage, {
        props: { revision: 0, source: 'local' },
        global: {
            directives: { pxScrollbar: {} },
            stubs: {
                PxButton: true,
                PxEmpty: true,
                PxIcon: true,
                PxInput: true,
                PxStatePanel: true,
                PixivRemoteThumb: {
                    name: 'PixivRemoteThumb',
                    props: ['localUrl', 'remoteUrl', 'usage', 'showRing', 'retryLabel', 'eager'],
                    template:
                        '<div class="thumb-stub" :data-local="localUrl ?? \'\'" :data-remote="remoteUrl ?? \'\'" />',
                },
            },
        },
    })
}

describe('Pixiv 标签页标签详情图标补全', () => {
    beforeAll(() => {
        registerMessages('test-pixiv-tags', pixivMessages)
    })

    afterAll(() => {
        unregisterMessages('test-pixiv-tags')
    })

    afterEach(() => {
        setPixivOfflineMode(false)
        mocks.listPixivTags.mockReset()
        mocks.refreshPixivTagCovers.mockReset()
    })

    it('列表加载后只为缺图标的标签批量补标签详情图标，并合并回卡片', async () => {
        const page: PixivTagPage = {
            items: [
                tag('女の子'),
                tag('猫', {
                    coverRemoteUrl: 'https://i.pximg.net/cat.jpg',
                    coverSource: 'remote',
                    coverFetchedAt: 1_700_000_000_000,
                    complete: true,
                }),
            ],
            total: 2,
            nextCursor: null,
        }
        mocks.listPixivTags.mockResolvedValue(page)
        mocks.refreshPixivTagCovers.mockResolvedValue({
            items: [
                {
                    tag: '女の子',
                    coverLocalUrl: null,
                    coverRemoteUrl: 'https://i.pximg.net/woman.jpg',
                    coverSource: 'remote',
                    coverFetchedAt: 1_700_000_000_000,
                },
            ],
        })

        const wrapper = mountPage()
        try {
            await flushPromises()
            await vi.waitFor(() => {
                expect(mocks.refreshPixivTagCovers).toHaveBeenCalledTimes(1)
            })
            expect(mocks.refreshPixivTagCovers).toHaveBeenCalledWith(['女の子'])
            await vi.waitFor(() => {
                expect(
                    wrapper
                        .find('.thumb-stub[data-remote="https://i.pximg.net/woman.jpg"]')
                        .exists(),
                ).toBe(true)
            })
            expect(
                wrapper.find('.thumb-stub[data-remote="https://i.pximg.net/cat.jpg"]').exists(),
            ).toBe(true)
        } finally {
            wrapper.unmount()
        }
    })

    it('离线时不请求标签详情接口，保持占位图标', async () => {
        setPixivOfflineMode(true)
        mocks.listPixivTags.mockResolvedValue({
            items: [tag('女の子')],
            total: 1,
            nextCursor: null,
        })

        const wrapper = mountPage()
        try {
            await flushPromises()
            expect(mocks.listPixivTags).toHaveBeenCalledTimes(1)
            expect(mocks.refreshPixivTagCovers).not.toHaveBeenCalled()
            expect(wrapper.find('.thumb-stub[data-remote=""]').exists()).toBe(true)
        } finally {
            wrapper.unmount()
        }
    })
})
